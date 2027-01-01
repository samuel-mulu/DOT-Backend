import { Router } from 'express';
import { z } from 'zod';
import { createSaleSchema, isoDate } from '../shared';
import { Prisma } from '../generated/prisma/client';
import { audit } from '../lib/audit';
import { can, canAny, checkScope, locationScope } from '../lib/auth';
import { dateOnly, todayIso } from '../lib/dates';
import { db, type Tx } from '../lib/db';
import { sendFile } from '../lib/files';
import { HttpError, body, idParam, notFound } from '../lib/http';
import { announce } from '../lib/live';
import { ZERO, assertOpen, assertWholePieces, iso, loadDay, lockLocations, pricesOn, unclosedDayBefore, workingDate } from '../lib/stock';
import { saleDocument } from '../lib/documents';

export const salesRouter = Router();
salesRouter.use(canAny('sales.create', 'reports.view', 'closes.verify'));

export const saleInclude = {
  location: { select: { id: true, name: true, type: true } },
  paymentMethod: { select: { name: true } },
  createdBy: { select: { fullName: true } },
  items: { include: { product: { select: { name: true, unit: true } } }, orderBy: { product: { sortOrder: 'asc' } } },
} satisfies Prisma.SaleInclude;

// A branch sells for the day that will be closed next. Production has no close, so it is always today.
const saleDate = (tx: Tx, place: { id: string; type: string }) => (place.type === 'BRANCH' ? workingDate(tx, place.id) : todayIso());

// Products with today's price, and how the place can be paid.
salesRouter.get('/options', can('sales.create'), async (req, res) => {
  const { locationId } = z.object({ locationId: z.uuid() }).parse(req.query);
  checkScope(res.locals.user, locationId);
  const place = await db.location.findUnique({ where: { id: locationId } });
  if (!place?.isActive) throw notFound('Location');
  const [prices, products, paymentMethods] = await Promise.all([
    pricesOn(db, locationId, todayIso()),
    db.product.findMany({
      where: { isActive: true }, select: { id: true, name: true, nameEn: true, unit: true, category: { select: { name: true } } },
      orderBy: [{ category: { sortOrder: 'asc' } }, { sortOrder: 'asc' }, { name: 'asc' }],
    }),
    db.paymentMethod.findMany({
      where: { isActive: true, ...(place.type === 'BRANCH' ? { locations: { some: { locationId } } } : {}) },
      select: { id: true, name: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    }),
  ]);
  res.json({ products: products.map((p) => ({ ...p, price: prices.get(p.id) ?? null })), paymentMethods });
});

salesRouter.get('/', async (req, res) => {
  const q = z
    .object({ kind: z.enum(['BULK', 'SINGLE']).optional(), locationId: z.uuid().optional(), from: isoDate.optional(), to: isoDate.optional(), page: z.coerce.number().int().min(1).max(100000).default(1) })
    .parse(req.query);
  const scope = locationScope(res.locals.user);
  const where: Prisma.SaleWhereInput = {
    kind: q.kind, businessDate: { gte: q.from && dateOnly(q.from), lte: q.to && dateOnly(q.to) },
    AND: [scope ? { locationId: scope } : {}, { locationId: q.locationId }],
  };
  const size = 50;
  const [total, rows] = await Promise.all([
    db.sale.count({ where }),
    db.sale.findMany({
      where, orderBy: { receiptNo: 'desc' }, skip: (q.page - 1) * size, take: size,
      select: {
        id: true, receiptNo: true, kind: true, businessDate: true, customerName: true, total: true, cancelledAt: true,
        location: { select: { name: true } }, paymentMethod: { select: { name: true } }, createdBy: { select: { fullName: true } },
      },
    }),
  ]);
  res.json({ rows, page: q.page, pages: Math.max(1, Math.ceil(total / size)) });
});

salesRouter.get('/:id', async (req, res) => {
  const sale = await db.sale.findUnique({ where: { id: idParam(req) }, include: saleInclude });
  if (!sale) throw notFound('Sale');
  checkScope(res.locals.user, sale.locationId);
  const canCancel = !sale.cancelledAt && iso(sale.businessDate) >= (await saleDate(db, sale.location));
  res.json({ ...sale, canCancel });
});

salesRouter.get('/:id/file', async (req, res) => {
  const sale = await db.sale.findUnique({ where: { id: idParam(req) }, include: saleInclude });
  if (!sale) throw notFound('Sale');
  checkScope(res.locals.user, sale.locationId);
  await sendFile(req, res, saleDocument(sale), `sale-${sale.receiptNo}`);
});

salesRouter.post('/', can('sales.create'), async (req, res) => {
  const input = body(createSaleSchema, req);
  const actor = res.locals.user;
  checkScope(actor, input.locationId);
  const sale = await db.$transaction(async (tx) => {
    await lockLocations(tx, input.locationId);
    const repeated = await tx.sale.findUnique({ where: { id: input.id }, include: saleInclude });
    if (repeated) {
      if (repeated.createdById !== actor.id) throw new HttpError(409, 'This sale already exists');
      return repeated;
    }
    const place = await tx.location.findUnique({ where: { id: input.locationId }, include: { paymentMethods: true } });
    if (!place?.isActive) throw new HttpError(400, 'Choose active locations');
    const method = await tx.paymentMethod.findUnique({ where: { id: input.paymentMethodId } });
    if (!method?.isActive || (place.type === 'BRANCH' && !place.paymentMethods.some((m) => m.paymentMethodId === method.id))) {
      throw new HttpError(400, 'Please check the highlighted fields', { paymentMethodId: 'This location does not accept this payment method' });
    }
    const products = await assertWholePieces(tx, input.items);
    const date = await saleDate(tx, place);

    if (!actor.permissions.includes('sales.price')) {
      const prices = await pricesOn(tx, place.id, date);
      for (const item of input.items) {
        if (!prices.get(item.productId)?.equals(item.unitPrice)) throw new HttpError(403, `You cannot change the price of ${products.get(item.productId)!.name}`);
      }
    }
    // What the branch has is only known when every earlier day is closed.
    if (place.type === 'BRANCH' && !(await unclosedDayBefore(tx, place.id, date))) {
      const day = await loadDay(tx, place.id, date);
      if (!day.isFirstDay) {
        for (const item of input.items) {
          const l = day.lines.get(item.productId);
          const available = l ? l.opening.plus(l.received).plus(l.transferIn).minus(l.transferOut).minus(l.saleQuantity) : ZERO;
          if (available.lt(item.quantity)) {
            throw new HttpError(400, `${products.get(item.productId)!.name}: only ${Prisma.Decimal.max(available, 0)} available`, { [`items.${item.productId}`]: `Only ${Prisma.Decimal.max(available, 0)} available` });
          }
        }
      }
    }

    const items = input.items.map((i) => ({ ...i, amount: ZERO.plus(i.quantity).times(i.unitPrice).toDecimalPlaces(2) }));
    const created = await tx.sale.create({
      data: {
        id: input.id, kind: input.kind, locationId: place.id, businessDate: dateOnly(date), customerName: input.customerName || null, customerPhone: input.customerPhone || null,
        paymentMethodId: method.id, note: input.note || null, createdById: actor.id, total: items.reduce((t, i) => t.plus(i.amount), ZERO), items: { create: items },
      },
      include: saleInclude,
    });
    await audit(tx, {
      userId: actor.id, action: 'sale.create', entity: 'Sale', entityId: created.id, label: `Sale ${created.receiptNo}`,
      after: { at: place.name, customer: created.customerName, total: created.total, payment: method.name },
    });
    return created;
  }, { timeout: 20_000 });
  announce('sale.changed', sale.locationId);
  res.status(201).json(sale);
});

salesRouter.post('/:id/cancel', can('sales.create'), async (req, res) => {
  const id = idParam(req);
  const actor = res.locals.user;
  const sale = await db.$transaction(async (tx) => {
    const found = await tx.sale.findUnique({ where: { id } });
    if (!found) throw notFound('Sale');
    checkScope(actor, found.locationId);
    await lockLocations(tx, found.locationId);
    const current = await tx.sale.findUniqueOrThrow({ where: { id }, include: saleInclude });
    if (current.cancelledAt) throw new HttpError(409, 'This sale was cancelled');
    if (current.location.type === 'BRANCH') await assertOpen(tx, current.locationId, current.businessDate);
    else if (iso(current.businessDate) !== todayIso()) throw new HttpError(409, 'Only a sale of today can be cancelled');
    const saved = await tx.sale.update({ where: { id }, data: { cancelledAt: new Date() }, include: saleInclude });
    await audit(tx, { userId: actor.id, action: 'sale.cancel', entity: 'Sale', entityId: id, label: `Sale ${saved.receiptNo}`, after: { total: saved.total } });
    return saved;
  });
  announce('sale.changed', sale.locationId);
  res.json(sale);
});

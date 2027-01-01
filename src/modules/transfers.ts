import { Router } from 'express';
import { z } from 'zod';
import { createTransferSchema, isoDate, receiveTransferSchema } from '../shared';
import type { Prisma } from '../generated/prisma/client';
import { audit } from '../lib/audit';
import { can, canAny, checkScope, locationScope } from '../lib/auth';
import { dateOnly } from '../lib/dates';
import { db } from '../lib/db';
import { HttpError, body, idParam, notFound } from '../lib/http';
import { transferDocument } from '../lib/documents';
import { sendFile } from '../lib/files';
import { announce } from '../lib/live';
import { assertOpen, assertWholePieces, iso, lastClosed, lockLocations, workingDate } from '../lib/stock';

export const transfersRouter = Router();
transfersRouter.use(canAny('transfers.create', 'transfers.receive', 'closes.verify', 'reports.view'));

export const include = {
  from: { select: { id: true, name: true, type: true } },
  to: { select: { id: true, name: true, type: true } },
  createdBy: { select: { fullName: true } },
  receivedBy: { select: { fullName: true } },
  items: { select: { productId: true, quantitySent: true, quantityReceived: true, product: { select: { name: true, unit: true, sortOrder: true } } }, orderBy: { product: { sortOrder: 'asc' } } },
} satisfies Prisma.TransferInclude;

// Places to send from and to. Staff choose a destination by name, without seeing its data.
transfersRouter.get('/places', async (_req, res) => {
  const scope = locationScope(res.locals.user);
  const places = await db.location.findMany({ where: { isActive: true }, select: { id: true, name: true, type: true }, orderBy: [{ type: 'asc' }, { name: 'asc' }] });
  res.json({ from: places.filter((p) => !scope || p.id === scope), to: places });
});

transfersRouter.get('/', async (req, res) => {
  const q = z
    .object({
      status: z.enum(['SENT', 'RECEIVED', 'CANCELLED']).optional(),
      locationId: z.uuid().optional(),
      from: isoDate.optional(),
      to: isoDate.optional(),
      page: z.coerce.number().int().min(1).max(100000).default(1),
    })
    .parse(req.query);
  const scope = locationScope(res.locals.user);
  const at = (id: string): Prisma.TransferWhereInput => ({ OR: [{ fromId: id }, { toId: id }] });
  const where: Prisma.TransferWhereInput = {
    status: q.status,
    businessDate: { gte: q.from && dateOnly(q.from), lte: q.to && dateOnly(q.to) },
    AND: [scope ? at(scope) : {}, q.locationId ? at(q.locationId) : {}],
  };
  const size = 50;
  const [total, rows] = await Promise.all([
    db.transfer.count({ where }),
    db.transfer.findMany({ where, include, orderBy: { receiptNo: 'desc' }, skip: (q.page - 1) * size, take: size }),
  ]);
  res.json({ rows, page: q.page, pages: Math.max(1, Math.ceil(total / size)) });
});

transfersRouter.get('/:id', async (req, res) => {
  const transfer = await db.transfer.findUnique({ where: { id: idParam(req) }, include });
  if (!transfer) throw notFound('Transfer');
  checkScope(res.locals.user, transfer.fromId, transfer.toId);
  // The days the receiver may choose, so yesterday's late delivery can count for yesterday.
  const last = await lastClosed(db, transfer.toId);
  const latest = await workingDate(db, transfer.toId);
  const first = [iso(transfer.businessDate), ...(last ? [iso(new Date(last.businessDate.getTime() + 86_400_000))] : [])].sort().at(-1)!;
  res.json({ ...transfer, receiveFrom: first < latest ? first : latest, receiveTo: latest });
});

transfersRouter.get('/:id/file', async (req, res) => {
  const transfer = await db.transfer.findUnique({ where: { id: idParam(req) }, include });
  if (!transfer) throw notFound('Transfer');
  checkScope(res.locals.user, transfer.fromId, transfer.toId);
  await sendFile(req, res, transferDocument(transfer), `receipt-${transfer.receiptNo}`);
});

transfersRouter.post('/', can('transfers.create'), async (req, res) => {
  const input = body(createTransferSchema, req);
  const actor = res.locals.user;
  checkScope(actor, input.fromId);
  const transfer = await db.$transaction(async (tx) => {
    await lockLocations(tx, input.fromId, input.toId);
    const repeated = await tx.transfer.findUnique({ where: { id: input.id }, include });
    if (repeated) {
      if (repeated.createdById !== actor.id) throw new HttpError(409, 'This transfer already exists');
      return repeated;
    }
    const places = await tx.location.findMany({ where: { id: { in: [input.fromId, input.toId] }, isActive: true } });
    if (places.length !== 2) throw new HttpError(400, 'Choose active locations');
    await assertWholePieces(tx, input.items);
    const created = await tx.transfer.create({
      data: {
        id: input.id, fromId: input.fromId, toId: input.toId, paperRef: input.paperRef || null, note: input.note || null,
        businessDate: dateOnly(await workingDate(tx, input.fromId)),
        status: 'SENT', sentAt: new Date(), createdById: actor.id,
        items: { create: input.items.map((i) => ({ productId: i.productId, quantitySent: i.quantity })) },
      },
      include,
    });
    await audit(tx, {
      userId: actor.id, action: 'transfer.send', entity: 'Transfer', entityId: created.id, label: `Receipt ${created.receiptNo}`,
      after: { from: created.from.name, to: created.to.name, products: created.items.length },
    });
    return created;
  });
  announce('transfer.sent', transfer.fromId, transfer.toId);
  res.status(201).json(transfer);
});

transfersRouter.post('/:id/receive', can('transfers.receive'), async (req, res) => {
  const id = idParam(req);
  const input = body(receiveTransferSchema, req);
  const actor = res.locals.user;
  const transfer = await db.$transaction(async (tx) => {
    const found = await tx.transfer.findUnique({ where: { id } });
    if (!found) throw notFound('Transfer');
    checkScope(actor, found.toId);
    await lockLocations(tx, found.fromId, found.toId);
    const current = await tx.transfer.findUniqueOrThrow({ where: { id }, include });
    if (current.status !== 'SENT') throw new HttpError(409, current.status === 'RECEIVED' ? 'This transfer is already confirmed' : 'This transfer was cancelled');

    const latest = await workingDate(tx, current.toId);
    const date = input.receivedDate ?? latest;
    if (date > latest) throw new HttpError(400, 'Choose an earlier day', { receivedDate: 'This day has not started' });
    if (date !== latest && date < iso(current.businessDate)) throw new HttpError(400, 'Choose a later day', { receivedDate: 'It was sent after this day' });
    await assertOpen(tx, current.toId, dateOnly(date));

    await assertWholePieces(tx, input.items);
    const counted = new Map(input.items.map((i) => [i.productId, i.quantity]));
    if (counted.size !== current.items.length || current.items.some((i) => !counted.has(i.productId))) {
      throw new HttpError(400, 'Enter a quantity for every product on the receipt');
    }
    const different: string[] = [];
    for (const item of current.items) {
      const quantityReceived = counted.get(item.productId)!;
      await tx.transferItem.update({ where: { transferId_productId: { transferId: id, productId: item.productId } }, data: { quantityReceived } });
      if (!item.quantitySent.equals(quantityReceived)) different.push(`${item.product.name}: sent ${item.quantitySent}, received ${quantityReceived}`);
    }
    const saved = await tx.transfer.update({
      where: { id },
      data: { status: 'RECEIVED', receivedById: actor.id, receivedAt: new Date(), receivedDate: dateOnly(date) },
      include,
    });
    await audit(tx, {
      userId: actor.id, action: 'transfer.receive', entity: 'Transfer', entityId: id, label: `Receipt ${saved.receiptNo}`,
      after: { at: saved.to.name, differences: different },
    });
    return saved;
  });
  announce('transfer.received', transfer.fromId, transfer.toId);
  res.json(transfer);
});

transfersRouter.post('/:id/cancel', can('transfers.create'), async (req, res) => {
  const id = idParam(req);
  const actor = res.locals.user;
  const transfer = await db.$transaction(async (tx) => {
    const found = await tx.transfer.findUnique({ where: { id } });
    if (!found) throw notFound('Transfer');
    checkScope(actor, found.fromId);
    await lockLocations(tx, found.fromId, found.toId);
    const current = await tx.transfer.findUniqueOrThrow({ where: { id } });
    if (current.status !== 'SENT') throw new HttpError(409, 'Only a transfer that is still on the way can be cancelled');
    await assertOpen(tx, current.fromId, current.businessDate);
    const saved = await tx.transfer.update({ where: { id }, data: { status: 'CANCELLED' }, include });
    await audit(tx, { userId: actor.id, action: 'transfer.cancel', entity: 'Transfer', entityId: id, label: `Receipt ${saved.receiptNo}` });
    return saved;
  });
  announce('transfer.changed', transfer.fromId, transfer.toId);
  res.json(transfer);
});

// Corrects a wrong confirmation: the receiver counts again.
transfersRouter.post('/:id/undo-receive', can('closes.verify'), async (req, res) => {
  const id = idParam(req);
  const actor = res.locals.user;
  const transfer = await db.$transaction(async (tx) => {
    const found = await tx.transfer.findUnique({ where: { id } });
    if (!found) throw notFound('Transfer');
    checkScope(actor, found.toId);
    await lockLocations(tx, found.fromId, found.toId);
    const current = await tx.transfer.findUniqueOrThrow({ where: { id }, include });
    if (current.status !== 'RECEIVED' || !current.receivedDate) throw new HttpError(409, 'This transfer is not confirmed');
    await assertOpen(tx, current.toId, current.receivedDate);
    await tx.transferItem.updateMany({ where: { transferId: id }, data: { quantityReceived: null } });
    const saved = await tx.transfer.update({
      where: { id }, data: { status: 'SENT', receivedById: null, receivedAt: null, receivedDate: null }, include,
    });
    await audit(tx, {
      userId: actor.id, action: 'transfer.undoReceive', entity: 'Transfer', entityId: id, label: `Receipt ${saved.receiptNo}`,
      after: { removed: current.items.map((i) => `${i.product.name}: ${i.quantityReceived}`) },
    });
    return saved;
  });
  announce('transfer.changed', transfer.fromId, transfer.toId);
  res.json(transfer);
});

import { Router } from 'express';
import { z } from 'zod';
import { formatEth, isoDate, reopenCloseSchema, submitCloseSchema } from '../shared';
import type { Prisma } from '../generated/prisma/client';
import { audit } from '../lib/audit';
import { can, canAny, checkScope, locationScope, type AuthUser } from '../lib/auth';
import { dateOnly, todayIso } from '../lib/dates';
import { db, type Tx } from '../lib/db';
import { HttpError, body, idParam, notFound } from '../lib/http';
import { announce } from '../lib/live';
import { closeDocument } from '../lib/documents';
import { ethName, sendFile } from '../lib/files';
import { ZERO, assertWholePieces, iso, lacksPrice, lastClosed, lineAmount, loadDay, lockLocations, pricesOn, unclosedDayBefore } from '../lib/stock';

export const closesRouter = Router();
closesRouter.use(canAny('closes.submit', 'closes.verify', 'reports.view'));

const include = {
  location: { select: { id: true, name: true } },
  preparedBy: { select: { id: true, fullName: true } },
  verifiedBy: { select: { fullName: true } },
  lines: { include: { product: { select: { name: true, unit: true } } }, orderBy: [{ product: { category: { sortOrder: 'asc' } } }, { product: { sortOrder: 'asc' } }] },
  wasteEntries: { include: { product: { select: { name: true, unit: true } }, wasteReason: { select: { name: true } } } },
  payments: { include: { paymentMethod: { select: { name: true } } }, orderBy: { paymentMethod: { sortOrder: 'asc' } } },
  expenses: true,
} satisfies Prisma.DailyCloseInclude;
export type FullClose = Prisma.DailyCloseGetPayload<{ include: typeof include }>;

const sum = (values: Prisma.Decimal[]) => values.reduce((total, v) => total.plus(v), ZERO);

export function moneyOf(close: { lines: { amount: Prisma.Decimal }[]; payments: { amount: Prisma.Decimal }[]; expenses: { amount: Prisma.Decimal }[] }) {
  const expected = sum(close.lines.map((l) => l.amount));
  const counted = sum([...close.payments, ...close.expenses].map((m) => m.amount));
  return { expected, counted, difference: counted.minus(expected) };
}

function view(close: FullClose, user: AuthUser) {
  const seesMoney = user.permissions.includes('prices.view');
  return {
    ...close,
    lines: close.lines.map((l) => (seesMoney ? l : { ...l, unitPrice: null, amount: null, saleAmount: null })),
    money: seesMoney ? moneyOf(close) : null,
    withoutPrice: close.lines.filter(lacksPrice).map((l) => l.product.name),
  };
}

// The same as moneyOf, added up by the database for a whole page of days.
async function moneyTotals(ids: string[]) {
  const where = { dailyCloseId: { in: ids } };
  const [lines, payments, expenses] = await Promise.all([
    db.dailyCloseLine.groupBy({ by: ['dailyCloseId'], where, _sum: { amount: true } }),
    db.payment.groupBy({ by: ['dailyCloseId'], where, _sum: { amount: true } }),
    db.expense.groupBy({ by: ['dailyCloseId'], where, _sum: { amount: true } }),
  ]);
  const of = (rows: typeof lines, id: string) => [{ amount: rows.find((r) => r.dailyCloseId === id)?._sum.amount ?? ZERO }];
  return (id: string) => moneyOf({ lines: of(lines, id), payments: of(payments, id), expenses: of(expenses, id) });
}

closesRouter.get('/', async (req, res) => {
  const q = z
    .object({
      locationId: z.uuid().optional(),
      status: z.enum(['OPEN', 'SUBMITTED', 'VERIFIED']).optional(),
      page: z.coerce.number().int().min(1).max(100000).default(1),
    })
    .parse(req.query);
  const scope = locationScope(res.locals.user);
  const where: Prisma.DailyCloseWhereInput = { status: q.status, AND: [scope ? { locationId: scope } : {}, { locationId: q.locationId }] };
  const size = 40;
  const [total, rows] = await Promise.all([
    db.dailyClose.count({ where }),
    db.dailyClose.findMany({
      where,
      include: {
        location: { select: { name: true } }, preparedBy: { select: { fullName: true } },
      },
      orderBy: [{ businessDate: 'desc' }, { location: { name: 'asc' } }],
      skip: (q.page - 1) * size,
      take: size,
    }),
  ]);
  const money = res.locals.user.permissions.includes('prices.view') ? await moneyTotals(rows.map((r) => r.id)) : null;
  res.json({
    rows: rows.map((row) => ({ ...row, money: money?.(row.id) ?? null })),
    page: q.page,
    pages: Math.max(1, Math.ceil(total / size)),
  });
});

// Everything the closing screen needs for one branch and one day.
closesRouter.get('/day', can('closes.submit'), async (req, res) => {
  const { locationId, date } = z.object({ locationId: z.uuid(), date: isoDate }).parse(req.query);
  const user = res.locals.user;
  checkScope(user, locationId);
  const [day, mustCloseFirst, existing, last, onTheWay, methods, wasteReasons, receipts] = await Promise.all([
    loadDay(db, locationId, date),
    unclosedDayBefore(db, locationId, date),
    db.dailyClose.findUnique({ where: { locationId_businessDate: { locationId, businessDate: dateOnly(date) } }, include }),
    lastClosed(db, locationId),
    db.transfer.count({ where: { toId: locationId, status: 'SENT', businessDate: { lte: dateOnly(date) } } }),
    db.paymentMethod.findMany({ where: { isActive: true, locations: { some: { locationId } } }, select: { id: true, name: true, type: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] }),
    db.wasteReason.findMany({ where: { isActive: true }, select: { id: true, name: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] }),
    db.sale.groupBy({ by: ['paymentMethodId'], where: { locationId, businessDate: dateOnly(date), cancelledAt: null }, _sum: { total: true } }),
  ]);
  const seesMoney = user.permissions.includes('prices.view');
  res.json({
    date,
    isFirstDay: day.isFirstDay,
    mustCloseFirst,
    laterClosed: !!last && iso(last.businessDate) > date,
    onTheWay,
    existing: existing && view(existing, user),
    lines: [...day.lines.values()].map(({ price, ...line }) => ({ ...line, hasPrice: price !== null, price: seesMoney ? price : null, saleAmount: seesMoney ? line.saleAmount : null })),
    paymentMethods: methods,
    wasteReasons,
    receipts: receipts.map((r) => ({ paymentMethodId: r.paymentMethodId, total: r._sum.total })), // already sold with a receipt, for the money step
  });
});

closesRouter.get('/:id', async (req, res) => {
  const close = await db.dailyClose.findUnique({ where: { id: idParam(req) }, include });
  if (!close) throw notFound('Daily close');
  checkScope(res.locals.user, close.locationId);
  const last = await lastClosed(db, close.locationId);
  res.json({ ...view(close, res.locals.user), isLatest: last?.id === close.id });
});

closesRouter.get('/:id/file', async (req, res) => {
  const close = await db.dailyClose.findUnique({ where: { id: idParam(req) }, include });
  if (!close) throw notFound('Daily close');
  checkScope(res.locals.user, close.locationId);
  const total = res.locals.user.permissions.includes('prices.view') ? moneyOf(close) : null;
  await sendFile(req, res, closeDocument(close, total), `day-${ethName(iso(close.businessDate))}`);
});

closesRouter.post('/', can('closes.submit'), async (req, res) => {
  const input = body(submitCloseSchema, req);
  const { locationId, date } = input;
  const actor = res.locals.user;
  checkScope(actor, locationId);
  if (date > todayIso()) throw new HttpError(400, 'This day has not started');

  const close = await db.$transaction(async (tx) => {
    await lockLocations(tx, locationId);
    const last = await lastClosed(tx, locationId);
    if (last && iso(last.businessDate) >= date) throw new HttpError(409, 'This day is already closed. Ask a manager to reopen it.');
    const earlier = await unclosedDayBefore(tx, locationId, date);
    if (earlier) throw new HttpError(409, `Close ${formatEth(earlier)} first`);

    const day = await loadDay(tx, locationId, date);
    await assertWholePieces(tx, [
      ...input.lines.flatMap((l) => [{ productId: l.productId, quantity: l.closing }, { productId: l.productId, quantity: l.opening ?? '0' }]),
      ...input.waste,
    ]);

    const counts = new Map(input.lines.map((l) => [l.productId, l]));
    const fields: Record<string, string> = {};
    const lines = [];
    // Sold and money are always calculated here, never taken from the browser.
    for (const [productId, line] of day.lines) {
      const count = counts.get(productId);
      counts.delete(productId);
      const opening = day.isFirstDay ? ZERO.plus(count?.opening ?? 0) : line.opening;
      const waste = sum(input.waste.filter((w) => w.productId === productId).map((w) => ZERO.plus(w.quantity)));
      const available = opening.plus(line.received).plus(line.transferIn).minus(line.transferOut);
      const moved = [opening, line.received, line.transferIn, line.transferOut, line.saleQuantity, waste].some((q) => !q.isZero());
      if (!count && moved) fields[productId] = `${line.product.name}: count what is left`;
      const closing = ZERO.plus(count?.closing ?? 0);
      const sold = available.minus(waste).minus(closing);
      if (sold.isNegative()) {
        fields[productId] = available.isNegative()
          ? `${line.product.name}: ${available.abs()} more sent out than the branch had`
          : `${line.product.name}: only ${available} available, but ${closing.plus(waste)} counted`;
      }
      if (!sold.isNegative() && sold.lt(line.saleQuantity)) fields[productId] = `${line.product.name}: ${line.saleQuantity} sold with a receipt, but the count shows only ${sold} sold`;
      if (!moved && closing.isZero()) continue;
      const unitPrice = line.price ?? ZERO;
      lines.push({
        productId, standard: line.standard, opening, received: line.received, transferIn: line.transferIn, transferOut: line.transferOut,
        waste, closing, sold, unitPrice, saleQuantity: line.saleQuantity, saleAmount: line.saleAmount, amount: lineAmount({ ...line, sold }, unitPrice),
      });
    }
    if (counts.size || input.waste.some((w) => !day.lines.has(w.productId))) throw new HttpError(400, 'A product in this count is switched off. Load the page again.');
    const problems = Object.values(fields);
    if (problems.length) throw new HttpError(400, problems.slice(0, 3).join('. ') + (problems.length > 3 ? ` +${problems.length - 3}` : ''), fields);

    const accepted = await tx.locationPaymentMethod.findMany({ where: { locationId } });
    if (input.payments.some((p) => !accepted.some((a) => a.paymentMethodId === p.paymentMethodId))) {
      throw new HttpError(400, 'This branch does not accept one of these payment methods');
    }

    const data = { status: 'SUBMITTED' as const, note: input.note || null, preparedById: actor.id, submittedAt: new Date(), verifiedById: null, verifiedAt: null };
    const where = { locationId_businessDate: { locationId, businessDate: dateOnly(date) } };
    const { id } = await tx.dailyClose.upsert({ where, create: { ...data, locationId, businessDate: dateOnly(date) }, update: data });
    await tx.dailyCloseLine.deleteMany({ where: { dailyCloseId: id } });
    await tx.wasteEntry.deleteMany({ where: { dailyCloseId: id } });
    await tx.payment.deleteMany({ where: { dailyCloseId: id } });
    await tx.expense.deleteMany({ where: { dailyCloseId: id } });
    await tx.dailyCloseLine.createMany({ data: lines.map((l) => ({ ...l, dailyCloseId: id })) });
    await tx.wasteEntry.createMany({ data: input.waste.map((w) => ({ ...w, note: w.note || null, dailyCloseId: id })) });
    await tx.payment.createMany({ data: input.payments.map((p) => ({ ...p, dailyCloseId: id })) });
    await tx.expense.createMany({ data: input.expenses.map((e) => ({ ...e, dailyCloseId: id })) });
    const saved = await tx.dailyClose.findUniqueOrThrow({ where: { id }, include });
    await audit(tx, {
      userId: actor.id, action: 'close.submit', entity: 'DailyClose', entityId: id, label: `${saved.location.name} ${formatEth(date)}`, after: moneyOf(saved),
    });
    return saved;
  }, { timeout: 20_000 });
  announce('close.submitted', locationId);
  res.status(201).json(view(close, actor));
});

async function lockedClose(tx: Tx, id: string, user: AuthUser) {
  const found = await tx.dailyClose.findUnique({ where: { id } });
  if (!found) throw notFound('Daily close');
  checkScope(user, found.locationId);
  await lockLocations(tx, found.locationId);
  return tx.dailyClose.findUniqueOrThrow({ where: { id }, include });
}

closesRouter.post('/:id/verify', can('closes.verify'), async (req, res) => {
  const id = idParam(req);
  const actor = res.locals.user;
  const close = await db.$transaction(async (tx) => {
    const current = await lockedClose(tx, id, actor);
    if (current.status !== 'SUBMITTED') throw new HttpError(409, 'Only a submitted day can be verified');
    if (current.preparedBy?.id === actor.id) throw new HttpError(403, 'Someone else must verify a day that you submitted');
    // Fill in prices that were added after the cashier submitted.
    const missing = current.lines.filter(lacksPrice);
    if (missing.length) {
      const prices = await pricesOn(tx, current.locationId, iso(current.businessDate));
      const still = missing.filter((l) => !prices.has(l.productId)).map((l) => l.product.name);
      if (still.length) throw new HttpError(400, `Set a price that starts on or before this day for: ${still.slice(0, 5).join(', ')}${still.length > 5 ? ` +${still.length - 5}` : ''}`);
      for (const l of missing) {
        const unitPrice = prices.get(l.productId)!;
        await tx.dailyCloseLine.update({
          where: { dailyCloseId_productId: { dailyCloseId: id, productId: l.productId } },
          data: { unitPrice, amount: lineAmount(l, unitPrice) },
        });
      }
    }
    const saved = await tx.dailyClose.update({ where: { id }, data: { status: 'VERIFIED', verifiedById: actor.id, verifiedAt: new Date() }, include });
    await audit(tx, {
      userId: actor.id, action: 'close.verify', entity: 'DailyClose', entityId: id, label: `${saved.location.name} ${formatEth(iso(saved.businessDate))}`, after: moneyOf(saved),
    });
    return saved;
  });
  announce('close.changed', close.locationId);
  res.json(view(close, actor));
});

closesRouter.post('/:id/reopen', can('closes.verify'), async (req, res) => {
  const id = idParam(req);
  const { reason } = body(reopenCloseSchema, req);
  const actor = res.locals.user;
  const close = await db.$transaction(async (tx) => {
    const current = await lockedClose(tx, id, actor);
    if (current.status === 'OPEN') throw new HttpError(409, 'This day is already open');
    // Later days start from this day's leftovers, so only the newest closed day can change.
    if ((await lastClosed(tx, current.locationId))?.id !== id) throw new HttpError(409, 'Reopen the later days first');
    const saved = await tx.dailyClose.update({ where: { id }, data: { status: 'OPEN', verifiedById: null, verifiedAt: null }, include });
    await audit(tx, {
      userId: actor.id, action: 'close.reopen', entity: 'DailyClose', entityId: id,
      label: `${saved.location.name} ${formatEth(iso(saved.businessDate))}`, after: { reason, ...moneyOf(current) },
    });
    return saved;
  });
  announce('close.changed', close.locationId);
  res.json(view(close, actor));
});

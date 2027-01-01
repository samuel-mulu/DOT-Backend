import { addDays } from '../shared';
import { Prisma } from '../generated/prisma/client';
import { dateOnly, todayIso } from './dates';
import type { Tx } from './db';
import { HttpError, notFound } from './http';

export const ZERO = new Prisma.Decimal(0);
export const iso = (date: Date) => date.toISOString().slice(0, 10);
const CLOSED = { in: ['SUBMITTED', 'VERIFIED'] as ('SUBMITTED' | 'VERIFIED')[] };

// Everything that changes the stock of a location takes this lock first,
// so a delivery can never slip in while the day is being closed.
export async function lockLocations(tx: Tx, ...ids: string[]) {
  await tx.$queryRaw`SELECT "id" FROM "Location" WHERE "id" IN (${Prisma.join(ids)}) ORDER BY "id" FOR UPDATE`;
}

export async function lastClosed(tx: Tx, locationId: string, before?: string) {
  return tx.dailyClose.findFirst({
    where: { locationId, status: CLOSED, ...(before ? { businessDate: { lt: dateOnly(before) } } : {}) },
    orderBy: { businessDate: 'desc' },
  });
}

// Today, or the next day when today is already closed.
export async function workingDate(tx: Tx, locationId: string): Promise<string> {
  const last = await lastClosed(tx, locationId);
  const today = todayIso();
  return last && iso(last.businessDate) >= today ? addDays(iso(last.businessDate), 1) : today;
}

export async function assertOpen(tx: Tx, locationId: string, date: Date) {
  const last = await lastClosed(tx, locationId);
  if (last && last.businessDate >= date) throw new HttpError(409, 'That day is already closed. Ask a manager to reopen it.');
}

// For each active branch (or one location): its newest closed day, and the first day before `date` that has stock movement
// or was reopened, and is not closed. One query, because the Home screen asks this for every branch.
export async function openDays(tx: Tx, date: string, locationId?: string) {
  return tx.$queryRaw<{ id: string; name: string; last: string | null; unclosed: string | null }[]>`
    SELECT l."id", l."name", c."last"::text AS last, LEAST(
      (SELECT MIN(t."businessDate") FROM "Transfer" t WHERE t."fromId" = l."id" AND t."status" <> 'CANCELLED' AND t."businessDate" > c."before" AND t."businessDate" < ${date}::date),
      (SELECT MIN(t."receivedDate") FROM "Transfer" t WHERE t."toId" = l."id" AND t."status" = 'RECEIVED' AND t."receivedDate" > c."before" AND t."receivedDate" < ${date}::date),
      (SELECT MIN(s."businessDate") FROM "Sale" s WHERE s."locationId" = l."id" AND s."cancelledAt" IS NULL AND s."businessDate" > c."before" AND s."businessDate" < ${date}::date),
      (SELECT MIN(d."businessDate") FROM "DailyClose" d WHERE d."locationId" = l."id" AND d."status" = 'OPEN' AND d."businessDate" > c."before" AND d."businessDate" < ${date}::date)
    )::text AS unclosed
    FROM "Location" l CROSS JOIN LATERAL (
      SELECT MAX(d."businessDate") AS "last", COALESCE(MAX(d."businessDate") FILTER (WHERE d."businessDate" < ${date}::date), '0001-01-01') AS "before"
      FROM "DailyClose" d WHERE d."locationId" = l."id" AND d."status" <> 'OPEN'
    ) c
    WHERE ${locationId ? Prisma.sql`l."id" = ${locationId}` : Prisma.sql`l."type" = 'BRANCH' AND l."isActive"`}
    ORDER BY l."name"`;
}

export const unclosedDayBefore = async (tx: Tx, locationId: string, date: string) => (await openDays(tx, date, locationId))[0]?.unclosed ?? null;

// Price of each product in one branch on one day. A branch price wins over the general price.
export async function pricesOn(tx: Tx, locationId: string, date: string) {
  const rows = await tx.productPrice.findMany({
    where: { effectiveFrom: { lte: dateOnly(date) }, OR: [{ locationId: null }, { locationId }] },
    distinct: ['productId', 'locationId'],
    orderBy: { effectiveFrom: 'desc' },
  });
  const prices = new Map<string, Prisma.Decimal>();
  for (const row of rows) if (row.locationId === null && row.price) prices.set(row.productId, row.price);
  for (const row of rows) if (row.locationId !== null && row.price) prices.set(row.productId, row.price);
  return prices;
}

// Receipts keep their own price. The rest of what was sold has the price of the day.
export const lineAmount = (l: { sold: Prisma.Decimal; saleQuantity: Prisma.Decimal; saleAmount: Prisma.Decimal }, unitPrice: Prisma.Decimal) =>
  l.sold.minus(l.saleQuantity).times(unitPrice).toDecimalPlaces(2).plus(l.saleAmount);
// True when part of what was sold has no price yet.
export const lacksPrice = (l: { sold: Prisma.Decimal; saleQuantity: Prisma.Decimal; unitPrice: Prisma.Decimal }) => l.sold.gt(l.saleQuantity) && l.unitPrice.isZero();

export type DayLine = {
  product: { id: string; name: string; unit: 'PIECE' | 'KG'; category: { name: string } };
  standard: Prisma.Decimal; opening: Prisma.Decimal; received: Prisma.Decimal; transferIn: Prisma.Decimal; transferOut: Prisma.Decimal;
  saleQuantity: Prisma.Decimal; saleAmount: Prisma.Decimal; // sold with a receipt
  price: Prisma.Decimal | null;
};

// All stock that moved in a branch on one day, before the closing count.
export async function loadDay(tx: Tx, locationId: string, date: string) {
  const location = await tx.location.findUnique({ where: { id: locationId } });
  if (location?.type !== 'BRANCH') throw notFound('Branch');
  const previous = await lastClosed(tx, locationId, date);
  const day = dateOnly(date);
  const products = await tx.product.findMany({
    select: { id: true, name: true, unit: true, isActive: true, category: { select: { name: true } } },
    orderBy: [{ category: { sortOrder: 'asc' } }, { sortOrder: 'asc' }, { name: 'asc' }],
  });
  const before = previous ? await tx.dailyCloseLine.findMany({ where: { dailyCloseId: previous.id } }) : [];
  const incoming = await tx.transferItem.findMany({
    where: { transfer: { toId: locationId, status: 'RECEIVED', receivedDate: day } },
    include: { transfer: { select: { from: { select: { type: true } } } } },
  });
  const outgoing = await tx.transferItem.findMany({ where: { transfer: { fromId: locationId, status: { not: 'CANCELLED' }, businessDate: day } } });
  const sold = await tx.saleItem.findMany({ where: { sale: { locationId, businessDate: day, cancelledAt: null } } });
  const prices = await pricesOn(tx, locationId, date);
  const standards = await tx.standardQuantity.findMany({ where: { locationId } });

  const lines = new Map<string, DayLine>();
  const active = new Set<string>();
  for (const { isActive, ...product } of products) {
    if (isActive) active.add(product.id);
    lines.set(product.id, { product, standard: ZERO, opening: ZERO, received: ZERO, transferIn: ZERO, transferOut: ZERO, saleQuantity: ZERO, saleAmount: ZERO, price: prices.get(product.id) ?? null });
  }
  const line = (id: string) => lines.get(id)!;
  for (const s of standards) line(s.productId).standard = s.quantity;
  for (const b of before) line(b.productId).opening = b.closing;
  for (const item of incoming) {
    const key = item.transfer.from.type === 'PRODUCTION' ? 'received' : 'transferIn';
    line(item.productId)[key] = line(item.productId)[key].plus(item.quantityReceived ?? 0);
  }
  for (const item of outgoing) line(item.productId).transferOut = line(item.productId).transferOut.plus(item.quantitySent);
  for (const item of sold) {
    line(item.productId).saleQuantity = line(item.productId).saleQuantity.plus(item.quantity);
    line(item.productId).saleAmount = line(item.productId).saleAmount.plus(item.amount);
  }
  for (const [id, l] of lines) {
    if (!active.has(id) && [l.opening, l.received, l.transferIn, l.transferOut, l.saleQuantity].every((q) => q.isZero())) lines.delete(id);
  }
  return { location, isFirstDay: !previous, lines };
}

export async function assertWholePieces(tx: Tx, items: { productId: string; quantity: string }[]) {
  const products = new Map((await tx.product.findMany({ where: { id: { in: items.map((i) => i.productId) } } })).map((p) => [p.id, p]));
  for (const item of items) {
    const product = products.get(item.productId);
    if (!product) throw new HttpError(400, 'A selected product does not exist');
    if (product.unit === 'PIECE' && !Number.isInteger(Number(item.quantity))) {
      throw new HttpError(400, `${product.name} is counted in whole pieces`, { [`items.${item.productId}`]: 'Use a whole number' });
    }
  }
  return products;
}

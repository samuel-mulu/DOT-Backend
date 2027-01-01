import { MAX_SHIFT_HOURS, REPORTS, ROLE_LABELS, formatEth, type Column, type Report, type ReportKey, type ReportQuery, type Row, reportInfo } from '../shared';
import { Prisma } from '../generated/prisma/client';
import { moneyOf } from '../modules/closes';
import { dateOnly } from './dates';
import { db } from './db';
import { HttpError } from './http';
import { iso } from './stock';

const text = (key: string, label: string): Column => ({ key, label, type: 'text' });
const word = (key: string, label: string): Column => ({ key, label, type: 'text', words: true });
const time = (key: string, label: string): Column => ({ key, label, type: 'time' });
const date = (key: string, label: string): Column => ({ key, label, type: 'date' });
const qty = (key: string, label: string): Column => ({ key, label, type: 'quantity' });
const money = (key: string, label: string): Column => ({ key, label, type: 'money' });
const num = (v: Prisma.Decimal | null) => (v === null ? null : Number(v));
const UNIT = { PIECE: 'Piece', KG: 'Kilo' } as const;
const STATUS = { OPEN: 'Open', SUBMITTED: 'Submitted', VERIFIED: 'Verified' } as const;

const inList = (column: Prisma.Sql, ids: string[]) => (ids.length ? Prisma.sql`AND ${column} IN (${Prisma.join(ids)})` : Prisma.empty);
const statuses = (q: ReportQuery) => (q.status === 'all' ? (['SUBMITTED', 'VERIFIED'] as const) : ([q.status] as const));
const closeWhere = (q: ReportQuery): Prisma.DailyCloseWhereInput => ({
  businessDate: { gte: dateOnly(q.from), lte: dateOnly(q.to) },
  status: { in: [...statuses(q)] },
  ...(q.branches.length ? { locationId: { in: q.branches } } : {}),
});
const productWhere = (q: ReportQuery): Prisma.ProductWhereInput => ({
  ...(q.categories.length ? { categoryId: { in: q.categories } } : {}),
  ...(q.products.length ? { id: { in: q.products } } : {}),
});

// The ledger sheets: one per branch, day and product group. Used by the daily report and its Excel file.
export async function ledgerDays(q: ReportQuery) {
  if (Date.parse(q.to) - Date.parse(q.from) > 30 * 86_400_000) throw new HttpError(400, 'Choose 31 days or less for the daily sheet');
  const closes = await db.dailyClose.findMany({
    where: closeWhere(q),
    include: {
      location: true, preparedBy: true, verifiedBy: true,
      lines: {
        where: { product: productWhere(q) },
        include: { product: { include: { category: true } } },
        orderBy: [{ product: { category: { sortOrder: 'asc' } } }, { product: { sortOrder: 'asc' } }],
      },
    },
    orderBy: [{ businessDate: 'asc' }, { location: { name: 'asc' } }],
  });
  const items = await db.transferItem.findMany({
    where: { transfer: { status: 'RECEIVED', from: { type: 'PRODUCTION' }, receivedDate: { gte: dateOnly(q.from), lte: dateOnly(q.to) } } },
    include: { transfer: { select: { receiptNo: true, toId: true, receivedDate: true } } },
    orderBy: { transfer: { receiptNo: 'asc' } },
  });
  const receipts = Map.groupBy(items, (i) => `${i.transfer.toId}|${iso(i.transfer.receivedDate!)}|${i.productId}`);
  return closes.map((c) => ({
    ...c,
    lines: c.lines.map((l) => ({
      ...l,
      receipts: (receipts.get(`${c.locationId}|${iso(c.businessDate)}|${l.productId}`) ?? []).map((i) => ({ no: i.transfer.receiptNo, quantity: Number(i.quantityReceived) })),
    })),
  }));
}

async function daily(q: ReportQuery) {
  const columns = [
    date('date', 'Date'), text('branch', 'Branch'), text('product', 'Product'), word('unit', 'Unit'), qty('standard', 'Standard'), qty('opening', 'Morning'),
    text('receipts', 'Receipt'), qty('received', 'Received'), qty('difference', 'Difference'), qty('transferIn', 'Moved in'), qty('transferOut', 'Moved out'),
    qty('waste', 'Waste'), qty('closing', 'Left'), qty('sold', 'Sold'), money('price', 'Price'), money('amount', 'Money'),
  ];
  const rows: Row[] = (await ledgerDays(q)).flatMap((c) =>
    c.lines.map((l) => ({
      date: iso(c.businessDate), branch: c.location.name, product: l.product.name, unit: UNIT[l.product.unit], standard: num(l.standard), opening: num(l.opening),
      receipts: l.receipts.map((r) => r.no).join(', '), received: num(l.received), difference: num(l.received.minus(l.standard)), transferIn: num(l.transferIn),
      transferOut: num(l.transferOut), waste: num(l.waste), closing: num(l.closing), sold: num(l.sold), price: num(l.unitPrice), amount: num(l.amount),
    })),
  );
  return { columns, rows: q.differences ? rows.filter((r) => r.difference !== 0) : rows };
}

async function moneySummary(q: ReportQuery) {
  const closes = await db.dailyClose.findMany({
    where: closeWhere(q),
    include: {
      location: true, lines: { select: { amount: true } }, expenses: true,
      payments: { include: { paymentMethod: true }, orderBy: { paymentMethod: { sortOrder: 'asc' } } },
    },
    orderBy: [{ businessDate: 'asc' }, { location: { name: 'asc' } }],
  });
  const methods = new Map(closes.flatMap((c) => c.payments.map((p) => [p.paymentMethodId, p.paymentMethod] as const)));
  const columns = [
    date('date', 'Date'), text('branch', 'Branch'), word('status', 'Status'), money('expected', 'Expected'),
    ...[...methods.values()].sort((a, b) => a.sortOrder - b.sortOrder).map((m) => money(m.id, m.name)),
    money('expenses', 'Expenses'), money('counted', 'Counted'), money('difference', 'Difference'),
  ];
  const rows: Row[] = closes.map((c) => {
    const { expected, counted, difference } = moneyOf(c);
    return {
      date: iso(c.businessDate), branch: c.location.name, status: STATUS[c.status], expected: num(expected),
      ...Object.fromEntries([...methods.keys()].map((id) => [id, num(c.payments.find((p) => p.paymentMethodId === id)?.amount ?? null)])),
      expenses: c.expenses.reduce((t, e) => t.plus(e.amount), new Prisma.Decimal(0)).toNumber(), counted: num(counted), difference: num(difference),
    };
  });
  return { columns, rows: q.differences ? rows.filter((r) => r.difference !== 0) : rows };
}

async function transferDifferences(q: ReportQuery) {
  const items = await db.transferItem.findMany({
    where: {
      product: productWhere(q),
      transfer: {
        status: { not: 'CANCELLED' },
        businessDate: { gte: dateOnly(q.from), lte: dateOnly(q.to) },
        ...(q.branches.length ? { OR: [{ fromId: { in: q.branches } }, { toId: { in: q.branches } }] } : {}),
      },
    },
    include: { product: true, transfer: { include: { from: true, to: true, receivedBy: true } } },
    orderBy: [{ transfer: { receiptNo: 'asc' } }, { product: { sortOrder: 'asc' } }],
    take: 20_001,
  });
  if (items.length > 20_000) throw new HttpError(400, 'Too many rows. Choose fewer days.');
  const rows: Row[] = items.map(({ transfer: t, ...i }) => ({
    date: iso(t.businessDate), receipt: String(t.receiptNo), from: t.from.name, to: t.to.name, product: i.product.name, unit: UNIT[i.product.unit],
    sent: num(i.quantitySent), received: num(i.quantityReceived), difference: i.quantityReceived ? num(i.quantityReceived.minus(i.quantitySent)) : null,
    by: t.receivedBy?.fullName ?? 'Not confirmed',
  }));
  return {
    columns: [
      date('date', 'Sent on'), text('receipt', 'Receipt'), text('from', 'From'), text('to', 'To'), text('product', 'Product'), word('unit', 'Unit'),
      qty('sent', 'Sent'), qty('received', 'Received'), qty('difference', 'Difference'), word('by', 'Confirmed by'),
    ],
    rows: q.differences ? rows.filter((r) => r.difference !== 0 && r.difference !== null) : rows,
  };
}

type Totals = { branch: string; product: string; category: string; unit: 'PIECE' | 'KG' } & Record<'days' | 'standard' | 'supplied' | 'sold' | 'amount' | 'closing' | 'waste' | 'wasteValue', number>;
// Adds up every day in the database, per product and branch.
const productTotals = (q: ReportQuery) => db.$queryRaw<Totals[]>`
  SELECT l."name" AS branch, p."name" AS product, c."name" AS category, p."unit"::text AS unit,
    COUNT(*)::int AS days, AVG(x."standard")::float8 AS standard,
    SUM(x."opening" + x."received" + x."transferIn" - x."transferOut")::float8 AS supplied,
    SUM(x."sold")::float8 AS sold, SUM(x."amount")::float8 AS amount, SUM(x."closing")::float8 AS closing,
    SUM(x."waste")::float8 AS waste, SUM(ROUND(x."waste" * x."unitPrice", 2))::float8 AS "wasteValue"
  FROM "DailyCloseLine" x
  JOIN "DailyClose" d ON d."id" = x."dailyCloseId"
  JOIN "Location" l ON l."id" = d."locationId"
  JOIN "Product" p ON p."id" = x."productId"
  JOIN "Category" c ON c."id" = p."categoryId"
  WHERE d."businessDate" BETWEEN ${q.from}::date AND ${q.to}::date
    AND d."status"::text IN (${Prisma.join([...statuses(q)])})
    ${inList(Prisma.sql`d."locationId"`, q.branches)} ${inList(Prisma.sql`p."categoryId"`, q.categories)} ${inList(Prisma.sql`p."id"`, q.products)}
  GROUP BY l."name", p."id", p."name", c."name", p."unit"`;

async function sales(q: ReportQuery) {
  const rows = (await productTotals(q)).filter((r) => r.sold > 0).sort((a, b) => b.amount - a.amount || b.sold - a.sold);
  return {
    columns: [text('product', 'Product'), text('category', 'Category'), text('branch', 'Branch'), word('unit', 'Unit'), qty('sold', 'Sold'), money('amount', 'Money')],
    rows: rows.map((r): Row => ({ product: r.product, category: r.category, branch: r.branch, unit: UNIT[r.unit], sold: r.sold, amount: r.amount })),
  };
}

async function leftover(q: ReportQuery) {
  const share = (r: Totals) => (r.supplied > 0 ? (100 * (r.closing + r.waste)) / r.supplied : 0);
  const rows = (await productTotals(q)).filter((r) => r.closing > 0 || r.waste > 0).sort((a, b) => share(b) - share(a));
  return {
    columns: [
      text('product', 'Product'), text('branch', 'Branch'), word('unit', 'Unit'), qty('standard', 'Standard per day'), qty('sold', 'Sold per day'),
      qty('closing', 'Left per day'), qty('waste', 'Waste in total'), money('wasteValue', 'Waste value'), { key: 'share', label: 'Not sold', type: 'percent' } as Column,
    ],
    rows: rows.map((r): Row => ({
      product: r.product, branch: r.branch, unit: UNIT[r.unit], standard: r.standard, sold: r.sold / r.days, closing: r.closing / r.days,
      waste: r.waste, wasteValue: r.wasteValue, share: share(r),
    })),
  };
}

async function receipts(q: ReportQuery) {
  const sales = await db.sale.findMany({
    where: {
      cancelledAt: null, businessDate: { gte: dateOnly(q.from), lte: dateOnly(q.to) },
      ...(q.branches.length ? { locationId: { in: q.branches } } : {}),
      ...(q.products.length || q.categories.length ? { items: { some: { product: productWhere(q) } } } : {}),
    },
    include: { location: true, paymentMethod: true, createdBy: { select: { fullName: true } }, items: { include: { product: true }, orderBy: { product: { sortOrder: 'asc' } } } },
    orderBy: { receiptNo: 'asc' }, take: 5001,
  });
  if (sales.length > 5000) throw new HttpError(400, 'Too many rows. Choose fewer days.');
  return {
    columns: [
      date('date', 'Date'), text('receipt', 'Receipt'), text('branch', 'Location'), word('kind', 'Kind'), text('customer', 'Customer'), text('product', 'Products'),
      text('payment', 'Paid with'), text('by', 'Sold by'), money('amount', 'Money'),
    ],
    rows: sales.map((s): Row => ({
      date: iso(s.businessDate), receipt: String(s.receiptNo), branch: s.location.name, kind: s.kind === 'BULK' ? 'Bulk' : 'Single', customer: s.customerName,
      product: s.items.map((i) => `${i.product.name}: ${Number(i.quantity)} × ${Number(i.unitPrice)}`).join(', '), payment: s.paymentMethod.name, by: s.createdBy.fullName, amount: num(s.total),
    })),
  };
}

async function handovers(q: ReportQuery) {
  const list = await db.handover.findMany({
    where: { status: { not: 'CANCELLED' }, businessDate: { gte: dateOnly(q.from), lte: dateOnly(q.to) }, ...(q.branches.length ? { locationId: { in: q.branches } } : {}) },
    include: { location: true, givenBy: true, receiver: true }, orderBy: { receiptNo: 'asc' },
  });
  const rows = list.map((h): Row => ({
    date: iso(h.businessDate), receipt: String(h.receiptNo), branch: h.location.name, giver: h.givenBy.fullName, by: h.receiver.fullName,
    status: h.status === 'RECEIVED' ? 'Confirmed' : 'Not confirmed', given: num(h.amount), received: num(h.receivedAmount), difference: h.receivedAmount && num(h.receivedAmount.minus(h.amount)),
  }));
  return {
    columns: [
      date('date', 'Date'), text('receipt', 'Receipt'), text('branch', 'Location'), text('giver', 'Given by'), text('by', 'Received by'), word('status', 'Status'),
      money('given', 'Given'), money('received', 'Received'), money('difference', 'Difference'),
    ],
    rows: q.differences ? rows.filter((r) => r.difference) : rows,
  };
}

async function attendance(q: ReportQuery) {
  const shifts = await db.attendance.findMany({
    where: { workDate: { gte: dateOnly(q.from), lte: dateOnly(q.to) }, ...(q.branches.length ? { locationId: { in: q.branches } } : {}) },
    include: { user: { select: { fullName: true, role: true } }, location: { select: { name: true } } },
    orderBy: [{ workDate: 'asc' }, { location: { name: 'asc' } }, { user: { fullName: 'asc' } }, { checkInAt: 'asc' }], take: 20_001,
  });
  if (shifts.length > 20_000) throw new HttpError(400, 'Too many rows. Choose fewer days.');
  const limit = Date.now() - MAX_SHIFT_HOURS * 3_600_000;
  return {
    columns: [
      date('date', 'Date'), text('by', 'Name'), word('role', 'Role'), text('branch', 'Location'), time('in', 'Checked in'), time('out', 'Checked out'),
      qty('hours', 'Hours'), text('distance', 'Distance'), word('note', 'Note'),
    ],
    rows: shifts.map((s): Row => ({
      date: iso(s.workDate), by: s.user.fullName, role: ROLE_LABELS[s.user.role], branch: s.location.name, in: s.checkInAt.toISOString(), out: s.checkOutAt?.toISOString() ?? null,
      hours: s.checkOutAt && Math.round((s.checkOutAt.getTime() - s.checkInAt.getTime()) / 36_000) / 100, distance: `${s.checkInDistance} m`,
      note: s.checkOutAt ? null : s.missedCheckOut || s.checkInAt.getTime() < limit ? 'No check-out' : 'Working now',
    })),
  };
}

const BUILD = { daily, money: moneySummary, transfers: transferDifferences, sales, leftover, receipts, handovers, attendance };
const CLOSED_DAYS: ReportKey[] = ['daily', 'money', 'sales', 'leftover'];

export async function buildReport(key: ReportKey, q: ReportQuery): Promise<Report> {
  const [{ columns, rows }, branches, categories, products] = await Promise.all([
    BUILD[key](q),
    db.location.findMany({ where: { id: { in: q.branches } }, orderBy: { name: 'asc' } }),
    db.category.findMany({ where: { id: { in: q.categories } }, orderBy: { sortOrder: 'asc' } }),
    db.product.findMany({ where: { id: { in: q.products } }, orderBy: { sortOrder: 'asc' } }),
  ]);
  const names = (list: { name: string }[]) => list.map((i) => i.name).join(', ');
  const totals: Row = {};
  const oneUnit = new Set(rows.map((r) => r.unit)).size <= 1; // pieces and kilos are never added together
  for (const c of columns) {
    const adds = c.type === 'money' ? c.key !== 'price' : c.type === 'quantity' && oneUnit && key !== 'leftover';
    if (adds) totals[c.key] = Math.round(rows.reduce((t, r) => t + Number(r[c.key] ?? 0), 0) * 1000) / 1000;
  }
  return {
    title: REPORTS.find((r) => r.key === key)!.label,
    filters: [
      q.from === q.to ? formatEth(q.from) : `${formatEth(q.from)} – ${formatEth(q.to)}`,
      names(branches) || (reportInfo(key)?.everywhere || key === 'receipts' ? 'All locations' : 'All branches'),
      ...(categories.length ? [names(categories)] : []),
      ...(products.length ? [names(products)] : []),
      ...(q.status === 'all' || !CLOSED_DAYS.includes(key) ? [] : [`${STATUS[q.status]} days only`]),
      ...(q.differences && ['daily', 'money', 'transfers', 'handovers'].includes(key) ? ['Only differences'] : []),
    ],
    columns,
    rows,
    totals,
  };
}

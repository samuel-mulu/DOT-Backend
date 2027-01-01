import { formatEth, type Column, type Report, type Row } from '../shared';
import type { Prisma } from '../generated/prisma/client';
import type { handoverInclude } from '../modules/money';
import type { saleInclude } from '../modules/sales';
import type { include as transferInclude } from '../modules/transfers';
import type { FullClose } from '../modules/closes';
import { timeOf } from './files';
import { iso } from './stock';

// One receipt or one day on paper, as PDF or Excel. Drawn by the same code as the reports.
const UNIT = { PIECE: 'Piece', KG: 'Kilo' } as const;
const text = (key: string, label: string, words?: true): Column => ({ key, label, type: 'text', words });
const qty = (key: string, label: string): Column => ({ key, label, type: 'quantity' });
const money = (key: string, label: string): Column => ({ key, label, type: 'money' });
type Fact = [name: string, value: string, word?: true];
const facts = (...list: (Fact | null | undefined | false | '')[]) => list.filter((f) => !!f);
const birr = (v: Prisma.Decimal) => `${Number(v).toLocaleString('en-US', { minimumFractionDigits: 2 })} Br`;
const base = { filters: [] as string[] };

export function saleDocument(s: Prisma.SaleGetPayload<{ include: typeof saleInclude }>): Report {
  return {
    ...base,
    title: `Sale ${s.receiptNo}`,
    facts: facts(
      ['Date', `${formatEth(iso(s.businessDate))} ${timeOf(s.createdAt)}`], ['Location', s.location.name], ['Kind', s.kind === 'BULK' ? 'Bulk' : 'Single', true],
      s.customerName && ['Customer', s.customerName], s.customerPhone && ['Phone', s.customerPhone], ['Paid with', s.paymentMethod.name],
      ['Sold by', s.createdBy.fullName], s.note && ['Note', s.note], s.cancelledAt && ['Status', 'Cancelled', true],
    ),
    columns: [text('product', 'Product'), text('unit', 'Unit', true), qty('quantity', 'Quantity'), money('price', 'Price'), money('amount', 'Money')],
    rows: s.items.map((i): Row => ({ product: i.product.name, unit: UNIT[i.product.unit], quantity: Number(i.quantity), price: Number(i.unitPrice), amount: Number(i.amount) })),
    totals: { amount: Number(s.total) },
    signatures: ['Seller', 'Customer'],
  };
}

export function transferDocument(t: Prisma.TransferGetPayload<{ include: typeof transferInclude }>): Report {
  const status = { SENT: 'On the way', RECEIVED: 'Confirmed', CANCELLED: 'Cancelled' } as const;
  return {
    ...base,
    title: `Receipt ${t.receiptNo}`,
    facts: facts(
      ['Date', `${formatEth(iso(t.businessDate))}${t.sentAt ? ` ${timeOf(t.sentAt)}` : ''}`], ['From', t.from.name], ['To', t.to.name], ['Status', status[t.status], true],
      ['Sent by', t.createdBy.fullName], t.receivedBy && ['Confirmed by', t.receivedBy.fullName], t.receivedDate && ['Counted for', formatEth(iso(t.receivedDate))],
      t.paperRef && ['Paper receipt', t.paperRef], t.note && ['Note', t.note],
    ),
    columns: [text('product', 'Product'), text('unit', 'Unit', true), qty('sent', 'Sent'), qty('received', 'Received'), qty('difference', 'Difference')],
    rows: t.items.map((i): Row => ({
      product: i.product.name, unit: UNIT[i.product.unit], sent: Number(i.quantitySent), received: i.quantityReceived && Number(i.quantityReceived),
      difference: i.quantityReceived && Number(i.quantityReceived.minus(i.quantitySent)),
    })),
    totals: {},
    signatures: ['Sender', 'Receiver'],
  };
}

export function handoverDocument(h: Prisma.HandoverGetPayload<{ include: typeof handoverInclude }>): Report {
  const status = { SENT: 'Not confirmed', RECEIVED: 'Confirmed', CANCELLED: 'Cancelled' } as const;
  return {
    ...base,
    title: `Cash ${h.receiptNo}`,
    facts: facts(
      ['Date', `${formatEth(iso(h.businessDate))} ${timeOf(h.createdAt)}`], ['Location', h.location.name], ['Status', status[h.status], true],
      ['Given by', h.givenBy.fullName], ['Received by', h.receiver.fullName], h.note && ['Note', h.note],
    ),
    columns: [money('given', 'Given'), money('received', 'Received'), money('difference', 'Difference')],
    rows: [{ given: Number(h.amount), received: h.receivedAmount && Number(h.receivedAmount), difference: h.receivedAmount && Number(h.receivedAmount.minus(h.amount)) }],
    totals: {},
    signatures: ['Given by', 'Received by'],
  };
}

export function closeDocument(c: FullClose, total: { expected: Prisma.Decimal; counted: Prisma.Decimal; difference: Prisma.Decimal } | null): Report {
  const status = { OPEN: 'Reopened', SUBMITTED: 'To verify', VERIFIED: 'Verified' } as const;
  return {
    ...base,
    title: 'Closed day',
    facts: facts(
      ['Date', formatEth(iso(c.businessDate))], ['Branch', c.location.name], ['Status', status[c.status], true],
      c.preparedBy && ['Closed by', c.preparedBy.fullName], c.verifiedBy && ['Verified by', c.verifiedBy.fullName],
      ...(total ? [
        ...c.payments.map((p): Fact => [p.paymentMethod.name, birr(p.amount)]),
        ...c.expenses.map((e): Fact => [e.reason, birr(e.amount)]),
        ['Expected', birr(total.expected)] as Fact, ['Counted', birr(total.counted)] as Fact, ['Difference', birr(total.difference)] as Fact,
      ] : []),
      c.note && ['Note', c.note],
    ),
    columns: [
      text('product', 'Product'), qty('opening', 'Morning'), qty('received', 'Received'), qty('transferIn', 'Moved in'), qty('transferOut', 'Moved out'), qty('waste', 'Waste'),
      qty('closing', 'Left'), qty('sold', 'Sold'), ...(total ? [money('price', 'Price'), money('amount', 'Money')] : []),
    ],
    rows: c.lines.map((l): Row => ({
      product: l.product.name, opening: Number(l.opening), received: Number(l.received), transferIn: Number(l.transferIn), transferOut: Number(l.transferOut),
      waste: Number(l.waste), closing: Number(l.closing), sold: Number(l.sold), price: Number(l.unitPrice), amount: Number(l.amount),
    })),
    totals: total ? { amount: Number(total.expected) } : {},
    signatures: ['Prepared by', 'Verified by'],
  };
}

export function priceList(products: { name: string; nameEn: string | null; unit: 'PIECE' | 'KG'; category: { name: string }; price: Prisma.Decimal | null; branchPrices: { name?: string; price: Prisma.Decimal | null }[] }[], withPrices: boolean, today: string): Report {
  return {
    title: 'Products and prices', filters: [formatEth(today)],
    columns: [
      text('product', 'Product'), text('english', 'English name'), text('category', 'Category'), text('unit', 'Unit', true),
      ...(withPrices ? [money('price', 'Price'), text('branches', 'Branch prices')] : []),
    ],
    rows: products.map((p): Row => ({
      product: p.name, english: p.nameEn, category: p.category.name, unit: UNIT[p.unit], price: p.price && Number(p.price),
      branches: p.branchPrices.map((b) => `${b.name} ${Number(b.price)}`).join(', '),
    })),
    totals: {},
  };
}

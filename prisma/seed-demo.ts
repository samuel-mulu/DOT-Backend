// Loads the real days of data/ledger.xlsx into the demo database, after the normal seed.
// Safe to run again: when the days are already there, it only checks the totals.
import './demo-env'; // must stay first
import './seed';
import { fileURLToPath } from 'node:url';
import argon2 from 'argon2';
import ExcelJS from 'exceljs';
import { ethToIso, formatEth } from '../src/shared';
import { Prisma } from '../src/generated/prisma/client';
import { dateOnly } from '../src/lib/dates';
import { db, type Tx } from '../src/lib/db';
import { ZERO, loadDay } from '../src/lib/stock';
import catalog from './catalog.json';

type Quantities = Map<string, Prisma.Decimal>; // by product name
type Branch = 'Dashin' | 'Dejena' | 'One Dot';
type Place = Branch | 'Production';

const NO_MONEY = 'No money in the Excel';
const OPENING_STOCK = 'Opening stock for the demo';
const PEOPLE = [
  { fullName: 'Demo production', phone: '0900000001', role: 'PRODUCTION', place: 'Production' },
  { fullName: 'Demo cashier Dashin', phone: '0900000002', role: 'CASHIER', place: 'Dashin' },
  { fullName: 'Demo cashier Dejena', phone: '0900000003', role: 'CASHIER', place: 'Dejena' },
  { fullName: 'Demo cashier One Dot', phone: '0900000004', role: 'CASHIER', place: 'One Dot' },
  { fullName: 'Demo manager', phone: '0900000005', role: 'MANAGER', place: null },
] as const;

// ---------- Reading the Excel ----------

// The sheets write some names differently. Left: the sheet, right: catalog.json. One Dot has its own price in the name.
const OTHER_NAMES: Record<string, string> = {
  'ፍላወር -የ': 'ፍላወር', 'ብስኩት(ቆቆር)-ጭርናቄ': 'ብስኩት (ቆቆር)', 'ቸኮሌት': 'ቸኮሌት ዳቦ', 'ቺዝ ኬክ-200': 'ቺዝ ኬክ',
  'ኢንግልሽ ኬክ-110': 'ኢንግሊሽ ኬክ-110', 'ኢንግልሽ ኬክ-160': 'ኢንግሊሽ ኬክ-160', 'ደረቅ ኬከ - 120': 'ደረቅ ኬክ-120', 'ደረቅ ኬከ - 100': 'ደረቅ ኬክ-100',
  'ኢንግልሽ ኬክ-100': 'ኢንግሊሽ ኬክ-110', 'ኢንግልሽ ኬክ-150': 'ኢንግሊሽ ኬክ-160', 'ሕብሽቲ-1500': 'ሕብሽቲ-1600', 'ሕምባሻ-1400': 'ሕምባሻ-1500', 'ሕምባሻ-700': 'ሕምባሻ-900',
  'ኩኪሰ ናይ 1400': 'ኩኪስ-1400', 'ዳቦ ቆሎ ናይ 1200': 'ዳቦ ቆሎ-1200', 'ዳቦ ቆሎ ናይ 1000': 'ዳቦ ቆሎ-1000',
};
// In the cookie sheets, but not in the product list and without a price.
const NOT_PRODUCTS = ['ለስላሳ', 'ማይ 0.5 ሊትር', 'ኣይስክሬም', 'ባቅላባ 700'];

const simple = (name: string) => name.replace(/[\s()-]/g, ''); // spaces, hyphens and brackets differ between sheets
const names = new Map([...catalog.map((p) => [simple(p.name), p.name] as const), ...Object.entries(OTHER_NAMES).map(([a, b]) => [simple(a), b] as const)]);

const book = new ExcelJS.Workbook();
await book.xlsx.readFile(fileURLToPath(new URL('../data/ledger.xlsx', import.meta.url)));

function sheet(name: string) {
  const found = book.worksheets.find((s) => s.name.trim() === name);
  if (!found) throw new Error(`The Excel has no sheet "${name}"`);
  return found;
}
function read(cell: ExcelJS.Cell) {
  const value = cell.result ?? cell.value ?? 0; // a formula gives its result
  if (typeof value === 'string' && !value.trim()) return ZERO;
  if (!Number.isFinite(Number(value))) throw new Error(`${cell.worksheet.name} ${cell.address}: "${cell.text}" is not a number`);
  return new Prisma.Decimal(Number(value).toFixed(3));
}
function readDate(name: string, cell: string) {
  const [, day, month, year] = /(\d+)\/(\d+)\/(\d+)/.exec(sheet(name).getCell(cell).text) ?? [];
  if (!year) throw new Error(`${name} ${cell}: no date`);
  return ethToIso({ year: Number(year), month: Number(month), day: Number(day) });
}
// The product rows of a sheet, with the catalog name.
function products(name: string, firstRow: number) {
  const rows: { product: string; row: ExcelJS.Row }[] = [];
  for (let r = firstRow; r <= sheet(name).rowCount; r++) {
    const row = sheet(name).getRow(r);
    const text = row.getCell('B').text.trim();
    if (!/^\d+$/.test(row.getCell('A').text.trim()) || !text) continue; // totals and signatures
    if (NOT_PRODUCTS.includes(text)) continue;
    const product = names.get(simple(text));
    if (!product) throw new Error(`${name} row ${r}: "${text}" is not in catalog.json`);
    rows.push({ product, row });
  }
  return rows;
}

const RECEIVED = ['E', 'G', 'I', 'K'];
const LEFT = ['Q'];
const RETURNED = ['S', 'U'];
const next = (column: string) => String.fromCharCode(column.charCodeAt(0) + 1);

// The cake and bread sheets of one branch. Each group of columns is a receipt number and, beside it, a quantity.
function ledger(sheets: string[], soldColumn: string, receipts: string[]) {
  const rows = sheets.flatMap((name) => products(name, 8));
  const columns = [...RECEIVED, ...LEFT, ...RETURNED].filter((c) => c !== soldColumn);
  const entries = rows.flatMap(({ product, row }) =>
    columns.map((column) => ({ product, column, receipt: row.getCell(column).text.trim(), quantity: read(row.getCell(next(column))) })).filter((e) => !e.quantity.isZero()),
  );
  const unknown = entries.find((e) => !receipts.includes(e.receipt));
  if (unknown) throw new Error(`${sheets[0]}: receipt "${unknown.receipt}" of ${unknown.product} is not expected`);
  const dates = new Set(sheets.map((name) => readDate(name, 'B4')));
  if (dates.size !== 1) throw new Error(`${sheets.join(' and ')} have different dates`);
  return {
    date: [...dates][0]!,
    sold: new Map(rows.map(({ product, row }) => [product, read(row.getCell(soldColumn))])),
    // Every product of the sheets: an empty cell means that nothing was left.
    left: new Map(rows.map(({ product }) => [product, entries.find((e) => e.product === product && LEFT.includes(e.column))?.quantity ?? ZERO])),
    receipt(number: string, from = columns): Quantities {
      const found = entries.filter((e) => e.receipt === number && from.includes(e.column));
      if (!found.length) throw new Error(`${sheets[0]}: receipt ${number} is missing`);
      return new Map(found.map((e) => [e.product, e.quantity]));
    },
  };
}
function cookies(name: string) {
  const rows = products(name, 7);
  const column = (letter: string): Quantities => new Map(rows.map(({ product, row }) => [product, read(row.getCell(letter))]));
  return { date: readDate(name, 'A3'), opening: column('D'), sold: column('H'), left: column('I') };
}

const dashin = ledger(['Dashin-Torta & Cakes', 'Dashin-Dabo & Hibshti'], 'W', ['1970', '1971', '1972', '871', '872', '82', '83', '788']);
const dejena = ledger(['Dejena-Torta & Cakes', 'Dejena -Dabo & Hibshti'], 'U', ['1278', '1279', '909', '910', '787', '788']);
const oneDot = ledger(['One Dot- Dabo & Hibshti'], 'U', ['1']); // its cake sheet received nothing
const dashinCookies = cookies('kukis dashin');
const dejenaCookies = cookies('kukis Dejena');
const oneDotCookies = cookies('One Dot - kukis');

// ---------- Saving ----------

async function load(tx: Tx, passwordHash: string) {
  const places = new Map((await tx.location.findMany()).map((l) => [l.name, l.id]));
  const ids = new Map((await tx.product.findMany()).map((p) => [p.name, p.id]));
  const staff = new Map<string, string>();
  for (const { place, ...person } of PEOPLE) {
    const user = await tx.user.create({ data: { ...person, locationId: place && places.get(place)!, passwordHash } });
    if (place) staff.set(place, user.id);
  }

  // Without "received", everything that was sent arrived.
  async function transfer(paperRef: string, from: Place, to: Place, date: string, sent: Quantities, extra: { received?: Quantities; note?: string } = {}) {
    const extraProduct = [...(extra.received?.keys() ?? [])].find((name) => !sent.has(name));
    if (extraProduct) throw new Error(`Receipt ${paperRef}: ${extraProduct} was received but not sent`);
    await tx.transfer.create({
      data: {
        paperRef, fromId: places.get(from)!, toId: places.get(to)!, note: extra.note,
        businessDate: dateOnly(date), receivedDate: dateOnly(date), status: 'RECEIVED',
        createdById: staff.get(from)!, receivedById: staff.get(to)!,
        items: { create: [...sent].map(([name, quantity]) => ({ productId: ids.get(name)!, quantitySent: quantity, quantityReceived: extra.received ? (extra.received.get(name) ?? ZERO) : quantity })) },
      },
    });
  }

  // Products that are not in "left" were not counted that day, so their leftovers are carried forward.
  // "opening" is only for stock that no earlier day in the database explains.
  async function close(branch: Branch, date: string, note: string, left: Quantities, sold: Quantities, opening: Quantities = new Map()) {
    const locationId = places.get(branch)!;
    const day = await loadDay(tx, locationId, date);
    const lines = [];
    for (const [productId, l] of day.lines) {
      const name = l.product.name;
      const start = opening.get(name) ?? l.opening;
      const closing = left.get(name) ?? start;
      const result = start.plus(l.received).plus(l.transferIn).minus(l.transferOut).minus(closing);
      if (!result.equals(sold.get(name) ?? 0)) throw new Error(`${branch} ${formatEth(date)}, ${name}: sold is ${result}, but the Excel says ${sold.get(name) ?? 0}`);
      if ([start, l.received, l.transferIn, l.transferOut, closing].every((q) => q.isZero())) continue;
      const unitPrice = l.price ?? ZERO;
      lines.push({
        productId, standard: l.standard, opening: start, received: l.received, transferIn: l.transferIn, transferOut: l.transferOut,
        closing, sold: result, unitPrice, amount: result.times(unitPrice).toDecimalPlaces(2),
      });
    }
    await tx.dailyClose.create({
      data: { locationId, businessDate: dateOnly(date), status: 'SUBMITTED', note, preparedById: staff.get(branch)!, submittedAt: new Date(), lines: { create: lines } },
    });
  }
  const openingStock = (branch: Branch, date: string, stock: Quantities) => close(branch, date, OPENING_STOCK, stock, new Map(), stock);

  await transfer('1', 'Production', 'One Dot', oneDot.date, oneDot.receipt('1', RECEIVED));
  await transfer('1', 'One Dot', 'Production', oneDot.date, oneDot.receipt('1', RETURNED), { note: 'The Excel does not say where these went' });
  await close('One Dot', oneDot.date, NO_MONEY, oneDot.left, oneDot.sold);

  await close('Dashin', dashinCookies.date, NO_MONEY, dashinCookies.left, dashinCookies.sold, dashinCookies.opening);
  await close('Dejena', dejenaCookies.date, NO_MONEY, dejenaCookies.left, dejenaCookies.sold, dejenaCookies.opening);
  await openingStock('One Dot', ethToIso({ year: 2019, month: 4, day: 9 }), oneDotCookies.opening);
  await close('One Dot', oneDotCookies.date, NO_MONEY, oneDotCookies.left, oneDotCookies.sold);

  const dayBefore = ethToIso({ year: 2019, month: 4, day: 13 });
  await openingStock('Dashin', dayBefore, dashin.receipt('871'));
  await openingStock('Dejena', dayBefore, dejena.receipt('909'));

  for (const number of ['1970', '1971', '1972']) await transfer(number, 'Production', 'Dashin', dashin.date, dashin.receipt(number));
  for (const number of ['1278', '1279']) await transfer(number, 'Production', 'Dejena', dejena.date, dejena.receipt(number));
  await transfer('787', 'Production', 'Dejena', dejena.date, dejena.receipt('787'), { note: 'The Excel does not say who sent this' });
  for (const number of ['82', '83']) await transfer(number, 'One Dot', 'Dashin', dashin.date, dashin.receipt(number));
  await transfer('788', 'Dejena', 'Dashin', dejena.date, dejena.receipt('788'), { received: dashin.receipt('788') });

  await close('Dashin', dashin.date, NO_MONEY, dashin.left, dashin.sold);
  await close('Dejena', dejena.date, NO_MONEY, dejena.left, dejena.sold);
}

// ---------- Checking what is in the database ----------

async function check(tx: Tx) {
  const sum = (values: Prisma.Decimal[]) => values.reduce((total, v) => total.plus(v), ZERO).toNumber();
  async function day(branch: Branch, date: string) {
    const lines = await tx.dailyCloseLine.findMany({
      where: { dailyClose: { location: { name: branch }, businessDate: dateOnly(date) } }, include: { product: { include: { category: true } } },
    });
    const of = (category: string) => lines.filter((l) => l.product.category.name === category);
    const [cakes, bread] = [of('Cakes & Torta'), of('Bread & Hibshti')];
    return { cakes: sum(cakes.map((l) => l.sold)), bread: sum(bread.map((l) => l.sold)), left: sum([...cakes, ...bread].map((l) => l.closing)) };
  }
  const items = async (paperRefs: string[]) => tx.transferItem.findMany({ where: { transfer: { paperRef: { in: paperRefs } } } });
  const [a, b, c] = [await day('Dashin', '2026-12-23'), await day('Dejena', '2026-12-23'), await day('One Dot', '2026-10-04')];
  const [moved, returned] = [await items(['788']), await items(['82', '83'])];
  const totals: [string, number, number][] = [
    ['Dashin 14/4/2019 cakes sold', a.cakes, 219], ['Dashin 14/4/2019 bread sold', a.bread, 637], ['Dashin 14/4/2019 left', a.left, 170],
    ['Dejena 14/4/2019 cakes sold', b.cakes, 142], ['Dejena 14/4/2019 bread sold', b.bread, 416], ['Dejena 14/4/2019 left', b.left, 96],
    ['One Dot 24/1/2019 bread sold', c.bread, 55], ['One Dot 24/1/2019 left', c.left, 9],
    ['Receipt 788 sent', sum(moved.map((i) => i.quantitySent)), 40], ['Receipt 788 received', sum(moved.map((i) => i.quantityReceived ?? ZERO)), 35],
    ['Receipts 82 and 83', sum(returned.map((i) => i.quantitySent)), 69],
  ];
  const wrong = totals.filter(([, found, expected]) => found !== expected);
  if (wrong.length) throw new Error(`Different from the Excel: ${wrong.map(([label, found, expected]) => `${label} is ${found}, not ${expected}`).join('. ')}`);
  for (const [label, found] of totals) console.log(`${label}: ${found}`);
}

const loaded = await db.user.count({ where: { phone: { in: PEOPLE.map((p) => p.phone) } } });
if (loaded) {
  await check(db);
  console.log('The demo days were already loaded. Nothing was changed.');
} else {
  const passwordHash = await argon2.hash(process.env.DEMO_PASSWORD!);
  await db.$transaction(async (tx) => {
    await load(tx, passwordHash);
    await check(tx);
  }, { maxWait: 20_000, timeout: 180_000 });
  console.log(`Demo days loaded. Sign in with ${PEOPLE[0].phone} to ${PEOPLE.at(-1)!.phone} and DEMO_PASSWORD`);
}
await db.$disconnect();

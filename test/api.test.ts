// Runs against a real database. Set TEST_DATABASE_URL to an empty, migrated database whose name ends in "_test".
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.TEST_DATABASE_URL ?? '';
if (!/_test(\?|$)/.test(url)) throw new Error('Set TEST_DATABASE_URL to a database whose name ends in "_test"');
process.env.DATABASE_URL = url;
process.env.JWT_SECRET = 'test-secret-test-secret-test-secret-1234';
process.env.WEB_ORIGIN = 'http://localhost:3000';
process.env.ADMIN_PHONE = '0911000001';
process.env.ADMIN_PASSWORD = 'first-admin-pass';

let server: Server;
let base = '';
let db: typeof import('../src/lib/db').db;

class Client {
  cookies = new Map<string, string>();
  async call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const line of res.headers.getSetCookie()) {
      const [pair = ''] = line.split(';');
      const at = pair.indexOf('=');
      this.cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    const file = Buffer.from(await res.arrayBuffer());
    const isJson = res.headers.get('content-type')?.includes('json');
    return { status: res.status, data: isJson ? JSON.parse(file.toString()) : null, file };
  }
}
async function signIn(phone: string, password: string) {
  const client = new Client();
  expect((await client.call('POST', '/api/auth/login', { phone, password })).status).toBe(204);
  return client;
}

let admin: Client;
let branches: Record<string, string>;

beforeAll(async () => {
  ({ db } = await import('../src/lib/db'));
  await db.$executeRawUnsafe(
    'TRUNCATE "User","Session","RolePermission","Location","Category","Product","PaymentMethod","WasteReason","AuditLog","Transfer","DailyClose" CASCADE',
  );
  const { app } = await import('../src/app');
  const main = db.$disconnect;
  db.$disconnect = (async () => {}) as typeof main; // the seed closes the connection, the tests still need it
  await import('../prisma/seed');
  db.$disconnect = main;
  server = createServer(app).listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.close();
  await db.$disconnect();
});

describe('login', () => {
  it('blocks everything until the temporary password is changed', async () => {
    admin = await signIn('+251 911 000 001', 'first-admin-pass');
    expect((await admin.call('GET', '/api/users')).status).toBe(403);
    const changed = await admin.call('POST', '/api/auth/change-password', { currentPassword: 'first-admin-pass', newPassword: 'second-admin-pass' });
    expect(changed.status).toBe(204);
    expect((await admin.call('GET', '/api/users')).status).toBe(200);
  });
  it('rejects a wrong password, a missing login and another website', async () => {
    const c = new Client();
    expect((await c.call('POST', '/api/auth/login', { phone: '0911000001', password: 'wrong' })).status).toBe(401);
    expect((await c.call('GET', '/api/products')).status).toBe(401);
    expect((await admin.call('POST', '/api/waste-reasons', { name: 'x', sortOrder: 1 }, { origin: 'https://evil.example' })).status).toBe(403);
  });
  it('accepts two refreshes at once, and ends the session when an old token returns late', async () => {
    const c = await signIn('0911000001', 'second-admin-pass');
    const copy = new Client();
    copy.cookies = new Map(c.cookies);
    expect((await c.call('POST', '/api/auth/refresh')).status).toBe(204);
    expect((await copy.call('POST', '/api/auth/refresh')).status).toBe(204);
    await db.session.updateMany({ data: { rotatedAt: new Date(Date.now() - 60_000) } });
    expect((await copy.call('POST', '/api/auth/refresh')).status).toBe(401);
    expect((await c.call('GET', '/api/auth/me')).status).toBe(401);
  });
});

describe('import', () => {
  it('has the ledger products, standards and prices', async () => {
    const { data: products } = await admin.call('GET', '/api/products');
    expect(products).toHaveLength(84);
    const hibshti = products.find((p: any) => p.name === 'ሕብሽቲ-1600');
    expect(Number(hibshti.price)).toBe(1600);
    expect(hibshti.branchPrices.map((b: any) => [b.name, Number(b.price)])).toEqual([['One Dot', 1500]]);
    const { data: locations } = await admin.call('GET', '/api/locations');
    branches = Object.fromEntries(locations.map((l: any) => [l.name, l.id]));
    const { data: standards } = await admin.call('GET', `/api/locations/${branches.Dashin}/standards`);
    const cream = products.find((p: any) => p.name === 'ክሬም ኬክ');
    expect(Number(standards.find((s: any) => s.productId === cream.id).quantity)).toBe(80);
  });
});

describe('roles and permissions', () => {
  const pass = 'temporary-pass';
  async function createUser(fullName: string, phone: string, role: string, locationId: string | null) {
    const created = await admin.call('POST', '/api/users', { fullName, phone, role, locationId, password: pass });
    expect(created.status).toBe(201);
    const c = await signIn(phone, pass);
    await c.call('POST', '/api/auth/change-password', { currentPassword: pass, newPassword: 'my-own-password' });
    return { c, id: created.data.id as string };
  }

  it('needs a branch for a cashier and limits the cashier to it', async () => {
    const bad = await admin.call('POST', '/api/users', { fullName: 'A', phone: '0911000009', role: 'CASHIER', locationId: branches.Production, password: pass });
    expect(bad.status).toBe(400);
    expect(bad.data.fields.locationId).toBeTruthy();
    const { c, id } = await createUser('Cashier', '0911000002', 'CASHIER', branches.Dashin!);
    expect((await c.call('GET', '/api/locations')).data.map((l: any) => l.name)).toEqual(['Dashin']);
    const { data: products } = await c.call('GET', '/api/products');
    expect(products.every((p: any) => p.branchPrices.length === 0)).toBe(true); // One Dot prices stay hidden
    for (const path of ['/api/users', '/api/permissions', '/api/audit', '/api/sessions']) {
      expect((await c.call('GET', path)).status).toBe(403);
    }
    // Switching the account off works at once.
    expect((await admin.call('PATCH', `/api/users/${id}`, { isActive: false })).status).toBe(200);
    expect((await c.call('GET', '/api/auth/me')).status).toBe(401);
  });

  it('hides prices from production until the admin allows it', async () => {
    const { c } = await createUser('Baker', '0911000003', 'PRODUCTION', branches.Production!);
    const priced = async () => (await c.call('GET', '/api/products')).data.some((p: any) => p.price !== null);
    expect(await priced()).toBe(false);
    await admin.call('PUT', '/api/permissions/PRODUCTION', { permissions: ['products.view', 'prices.view'] });
    expect(await priced()).toBe(true);
  });

  it('does not let a manager with user rights create or change an admin', async () => {
    await admin.call('PUT', '/api/permissions/MANAGER', { permissions: ['users.manage'] });
    const { c } = await createUser('Manager', '0911000004', 'MANAGER', null);
    expect((await c.call('POST', '/api/users', { fullName: 'X', phone: '0911000010', role: 'ADMIN', locationId: null, password: pass })).status).toBe(403);
    const adminId = (await admin.call('GET', '/api/auth/me')).data.id;
    expect((await c.call('POST', `/api/users/${adminId}/reset-password`, { password: pass })).status).toBe(403);
    expect((await c.call('PUT', '/api/permissions/MANAGER', { permissions: [] })).status).toBe(403);
    expect((await admin.call('PATCH', `/api/users/${adminId}`, { isActive: false })).status).toBe(400);
  });
});

describe('prices and settings', () => {
  it('keeps history, allows branch prices, and can go back to the general price', async () => {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Addis_Ababa' }).format(new Date());
    const get = async () => (await admin.call('GET', '/api/products')).data.find((p: any) => p.name === 'ሕብሽቲ-1600');
    const { id } = await get();
    const set = (price: string | null, locationId: string | null, effectiveFrom = today) =>
      admin.call('POST', `/api/products/${id}/prices`, { price, locationId, effectiveFrom });
    expect((await set('1700', null)).status).toBe(201);
    expect((await set('1750.50', null)).status).toBe(201); // same day = correction
    expect((await set('2000', null, '2099-01-01')).status).toBe(201); // future price waits
    expect((await set('1', null, '2026-12-25')).status).toBe(400);
    expect((await set(null, null)).status).toBe(400);
    expect((await set(null, branches['One Dot']!)).status).toBe(201);
    const after = await get();
    expect(Number(after.price)).toBe(1750.5);
    expect(after.branchPrices).toEqual([]);
    expect((await admin.call('GET', `/api/products/${id}/prices`)).data).toHaveLength(5);
  });

  it('lets the admin add a payment method and choose it per branch', async () => {
    const created = await admin.call('POST', '/api/payment-methods', { name: 'M-PESA', type: 'MOBILE_BANKING', sortOrder: 4 });
    expect(created.status).toBe(201);
    expect((await admin.call('POST', '/api/payment-methods', { name: 'M-PESA', type: 'MOBILE_BANKING', sortOrder: 4 })).status).toBe(409);
    const updated = await admin.call('PATCH', `/api/locations/${branches.Dejena}`, { paymentMethodIds: [created.data.id] });
    expect(updated.data.paymentMethods.map((m: any) => m.paymentMethod.name)).toEqual(['M-PESA']);
  });

  it('writes the activity log without secrets', async () => {
    const rows = await db.auditLog.findMany();
    expect(rows.some((r) => r.action === 'price.set')).toBe(true);
    expect(JSON.stringify(rows)).not.toMatch(/argon2|temporary-pass|passwordHash/);
  });
});

describe('calendar', () => {
  it('converts the ledger dates both ways', async () => {
    const { ethToIso, formatEth, isoToEth } = await import('../src/shared');
    expect(formatEth('2026-12-23')).toBe('14/4/2019');
    expect(formatEth('2026-10-04')).toBe('24/1/2019');
    expect(formatEth('2023-09-11')).toBe('6/13/2015'); // leap year
    expect(formatEth('2023-09-12')).toBe('1/1/2016');
    const official = new Intl.DateTimeFormat('en-GB-u-ca-ethiopic', { day: 'numeric', month: 'numeric', year: 'numeric', timeZone: 'UTC' });
    for (let t = Date.UTC(1999, 0, 1); t < Date.UTC(2045, 0, 1); t += 86_400_000) {
      const iso = new Date(t).toISOString().slice(0, 10);
      const parts = Object.fromEntries(official.formatToParts(t).map((p) => [p.type, Number(p.value)]));
      const eth = isoToEth(iso);
      if (eth.day !== parts.day || eth.month !== parts.month || eth.year !== parts.year || ethToIso(eth) !== iso) throw new Error(iso);
    }
  });
});

describe('a real day, from the ledger (Dashin, cream cake, 14/4/2019)', () => {
  const pass = 'temporary-pass';
  let today = '';
  let cream = '';
  let hibshti = '';
  let cookies = '';
  const staff: Record<string, Client> = {};
  let money: Record<string, string> = {};
  let wasteReasonId = '';
  let closeId = '';
  const id = () => crypto.randomUUID();
  const send = (c: Client, from: string, to: string, items: [string, string][], transferId = id()) =>
    c.call('POST', '/api/transfers', { id: transferId, fromId: branches[from], toId: branches[to], paperRef: null, note: null, items: items.map(([productId, quantity]) => ({ productId, quantity })) });
  const receive = (c: Client, transferId: string, items: [string, string][]) =>
    c.call('POST', `/api/transfers/${transferId}/receive`, { items: items.map(([productId, quantity]) => ({ productId, quantity })) });
  const close = (c: Client, branch: string, lines: [string, string][], extra: object = {}) =>
    c.call('POST', '/api/closes', {
      locationId: branches[branch], date: today, note: null, lines: lines.map(([productId, closing]) => ({ productId, closing })), waste: [], payments: [], expenses: [], ...extra,
    });

  beforeAll(async () => {
    const { DEFAULT_PERMISSIONS } = await import('../src/shared');
    for (const [role, permissions] of Object.entries(DEFAULT_PERMISSIONS)) await admin.call('PUT', `/api/permissions/${role}`, { permissions });
    today = (await admin.call('GET', '/api/reports/today')).data.today;
    const { data: products } = await admin.call('GET', '/api/products');
    const find = (name: string) => products.find((p: any) => p.name === name).id;
    [cream, hibshti, cookies] = [find('ክሬም ኬክ'), find('ሕብሽቲ-1000'), find('ኩኪስ-1400')];
    money = Object.fromEntries((await admin.call('GET', '/api/payment-methods')).data.map((m: any) => [m.name, m.id]));
    wasteReasonId = (await admin.call('GET', '/api/waste-reasons')).data[0].id;
    let n = 20;
    for (const [name, role, place] of [['baker', 'PRODUCTION', 'Production'], ['dashin', 'CASHIER', 'Dashin'], ['onedot', 'CASHIER', 'One Dot'], ['boss', 'MANAGER', null]] as const) {
      const phone = `09110000${n++}`;
      await admin.call('POST', '/api/users', { fullName: name, phone, role, locationId: place ? branches[place] : null, password: pass });
      staff[name] = await signIn(phone, pass);
      await staff[name]!.call('POST', '/api/auth/change-password', { currentPassword: pass, newPassword: 'my-own-password' });
    }
  });

  it('sends once even when pressed twice, and only from the own location', async () => {
    const same = id();
    const first = await send(staff.baker!, 'Production', 'Dashin', [[cream, '54'], [hibshti, '5'], [cookies, '2.5']], same);
    const again = await send(staff.baker!, 'Production', 'Dashin', [[cream, '54']], same);
    expect(first.status).toBe(201);
    expect(again.data.receiptNo).toBe(first.data.receiptNo);
    expect(await db.transfer.count()).toBe(1);
    expect((await send(staff.dashin!, 'Production', 'Dashin', [[cream, '1']])).status).toBe(403);
    expect((await send(staff.baker!, 'Production', 'Dashin', [[cream, '1.5']])).status).toBe(400); // whole pieces
    expect((await receive(staff.onedot!, same, [[cream, '54'], [hibshti, '5'], [cookies, '2.5']])).status).toBe(403);
    expect((await receive(staff.dashin!, same, [[cream, '54']])).status).toBe(400); // every product must be counted
    expect((await receive(staff.dashin!, same, [[cream, '54'], [hibshti, '4'], [cookies, '2.5']])).status).toBe(200);
    expect((await receive(staff.dashin!, same, [[cream, '54'], [hibshti, '4'], [cookies, '2.5']])).status).toBe(409);
  });

  it('moves 8 cakes from One Dot to Dashin', async () => {
    const delivery = await send(staff.baker!, 'Production', 'One Dot', [[cream, '20']]);
    await receive(staff.onedot!, delivery.data.id, [[cream, '20']]);
    const move = await send(staff.onedot!, 'One Dot', 'Dashin', [[cream, '8']]);
    expect((await receive(staff.dashin!, move.data.id, [[cream, '8']])).status).toBe(200);
  });

  it('stops a count that cannot be right', async () => {
    expect((await close(staff.dashin!, 'Dashin', [[cream, '5']])).data.fields).toHaveProperty(hibshti);
    const over = await close(staff.dashin!, 'Dashin', [[cream, '63'], [hibshti, '0'], [cookies, '0']]);
    expect(over.status).toBe(400);
    expect(over.data.message).toContain('only 62 available');
    expect((await close(staff.dashin!, 'One Dot', [[cream, '1']])).status).toBe(403);
  });

  it('calculates sold and money like the ledger', async () => {
    const closed = await close(staff.dashin!, 'Dashin', [[cream, '5'], [hibshti, '1'], [cookies, '1.25']], {
      waste: [{ productId: hibshti, wasteReasonId, quantity: '1', note: null }],
      payments: [{ paymentMethodId: money.Cash, amount: '3000' }, { paymentMethodId: money.Telebirr, amount: '600.50' }],
      expenses: [{ reason: 'Transport', amount: '100' }],
    });
    expect(closed.status).toBe(201);
    closeId = closed.data.id;
    const line = (p: string) => closed.data.lines.find((l: any) => l.productId === p);
    expect(Number(line(cream).sold)).toBe(57); // 54 + 8 - 5, as in the Excel
    expect(Number(line(hibshti).sold)).toBe(2); // 4 received - 1 waste - 1 left
    expect(Number(line(cookies).amount)).toBe(1750); // 1.25 kilo x 1400
    expect(closed.data.withoutPrice).toEqual(['ክሬም ኬክ']);
    expect(Number(closed.data.money.expected)).toBe(3750);
    expect(Number(closed.data.money.difference)).toBe(-49.5);
    expect((await close(staff.dashin!, 'Dashin', [[cream, '5']])).status).toBe(409);
  });

  it('keeps a closed day closed', async () => {
    const late = await send(staff.baker!, 'Production', 'Dashin', [[cream, '3']]);
    const counted = await staff.dashin!.call('POST', `/api/transfers/${late.data.id}/receive`, { receivedDate: today, items: [{ productId: cream, quantity: '3' }] });
    expect(counted.status).toBe(409);
    const ok = await receive(staff.dashin!, late.data.id, [[cream, '3']]); // counts for tomorrow
    expect(ok.data.receivedDate.slice(0, 10) > today).toBe(true);
    expect((await staff.boss!.call('POST', `/api/transfers/${late.data.id}/undo-receive`)).data.status).toBe('SENT');
    expect((await staff.baker!.call('POST', `/api/transfers/${late.data.id}/cancel`)).data.status).toBe('CANCELLED');
  });

  it('needs a price and a second person to verify', async () => {
    expect((await staff.dashin!.call('POST', `/api/closes/${closeId}/verify`)).status).toBe(403);
    const blocked = await staff.boss!.call('POST', `/api/closes/${closeId}/verify`);
    expect(blocked.status).toBe(400);
    expect(blocked.data.message).toContain('ክሬም ኬክ');
    // A first price may start in the past. It never changes a price that was in use.
    const price = (productId: string) => admin.call('POST', `/api/products/${productId}/prices`, { locationId: null, price: '85', effectiveFrom: '2026-12-01' });
    expect((await price(cream)).status).toBe(201);
    expect((await admin.call('POST', `/api/products/${cream}/prices`, { locationId: null, price: '1', effectiveFrom: '2026-12-02' })).status).toBe(400);
    const verified = await staff.boss!.call('POST', `/api/closes/${closeId}/verify`);
    expect(verified.data.status).toBe('VERIFIED');
    expect(Number(verified.data.money.expected)).toBe(3750 + 57 * 85);
  });

  it('reopens only the newest day, and the next day starts from the leftovers', async () => {
    const { addDays } = await import('../src/shared');
    const { loadDay } = await import('../src/lib/stock');
    const next = await loadDay(db, branches.Dashin!, addDays(today, 1));
    expect(next.isFirstDay).toBe(false);
    expect(Number(next.lines.get(cream)!.opening)).toBe(5);
    expect((await staff.boss!.call('POST', `/api/closes/${closeId}/reopen`, { reason: '' })).status).toBe(400);
    expect((await staff.boss!.call('POST', `/api/closes/${closeId}/reopen`, { reason: 'Wrong count' })).data.status).toBe('OPEN');
    const again = await close(staff.dashin!, 'Dashin', [[cream, '6'], [hibshti, '1'], [cookies, '1.25']]);
    expect(Number(again.data.lines.find((l: any) => l.productId === cream).sold)).toBe(56);
    expect(again.data.payments).toHaveLength(0); // the old count is replaced, not added to
  });

  it('gives the same totals on screen, in Excel and in PDF', async () => {
    const q = `from=${today}&to=${today}`;
    expect((await staff.dashin!.call('GET', `/api/reports/money?${q}`)).status).toBe(403);
    const sales = await staff.boss!.call('GET', `/api/reports/sales?${q}`);
    expect(sales.data.totals.amount).toBe(56 * 85 + 3 * 1000 + 1750);
    expect(sales.data.totals.sold).toBeUndefined(); // pieces and kilos are not added together
    const differences = await staff.boss!.call('GET', `/api/reports/transfers?${q}&differences=true`);
    expect(differences.data.rows.map((r: any) => [r.product, r.difference])).toEqual([['ሕብሽቲ-1000', -1]]);

    const { default: ExcelJS } = await import('exceljs');
    for (const key of ['daily', 'money', 'transfers', 'sales', 'leftover']) {
      expect((await staff.boss!.call('GET', `/api/reports/${key}?${q}`)).status).toBe(200);
      const pdf = await staff.boss!.call('GET', `/api/reports/${key}?${q}&format=pdf`);
      expect(pdf.file.subarray(0, 5).toString()).toBe('%PDF-');
      const excel = await staff.boss!.call('GET', `/api/reports/${key}?${q}&format=xlsx`);
      const book = new ExcelJS.Workbook();
      await book.xlsx.load(excel.file as never);
      if (key === 'sales') {
        const sheet = book.worksheets[0]!;
        expect((sheet.getCell(sheet.rowCount, 6).value as any).result).toBe(sales.data.totals.amount);
      }
      if (key === 'daily') {
        const row = book.worksheets[0]!.getRow(8);
        expect(row.getCell(2).value).toBe('ክሬም ኬክ');
        expect((row.getCell(22).value as any).result).toBe(56);
      }
      if (process.env.SAVE_FILES) {
        const { writeFileSync } = await import('node:fs');
        writeFileSync(`${process.env.SAVE_FILES}/${key}.pdf`, pdf.file);
        writeFileSync(`${process.env.SAVE_FILES}/${key}.xlsx`, excel.file);
      }
    }
  });
});

describe('sales with a receipt, cash and attendance', () => {
  const pass = 'temporary-pass';
  const id = () => crypto.randomUUID();
  const staff: Record<string, Client> = {};
  const ids: Record<string, string> = {};
  const product: Record<string, string> = {};
  let money: Record<string, string> = {};
  let today = '';
  const PLACE = { latitude: 13.4967, longitude: 39.4753 }; // the branch on the map
  const at = (meters: number, extra: object = {}) => ({ latitude: PLACE.latitude + meters / 111_195, longitude: PLACE.longitude, accuracy: 20, capturedAt: new Date().toISOString(), ...extra });
  const sell = (c: Client, place: string, kind: string, items: [string, string, string][], extra: object = {}) =>
    c.call('POST', '/api/sales', {
      id: id(), locationId: branches[place], kind, customerName: kind === 'BULK' ? 'Hotel' : null, customerPhone: null, paymentMethodId: money.Cash, note: null,
      items: items.map(([productId, quantity, unitPrice]) => ({ productId, quantity, unitPrice })), ...extra,
    });
  const held = async (c: Client, place: string) => Number((await c.call('GET', '/api/money/held')).data.find((h: any) => h.name === place)?.held);

  beforeAll(async () => {
    today = (await admin.call('GET', '/api/reports/today')).data.today;
    for (const p of (await admin.call('GET', '/api/products')).data) product[p.name] = p.id;
    money = Object.fromEntries((await admin.call('GET', '/api/payment-methods')).data.map((m: any) => [m.name, m.id]));
    let n = 60;
    for (const [name, role, place] of [['maker', 'PRODUCTION', 'Production'], ['seller', 'CASHIER', 'Dejena'], ['other', 'CASHIER', 'One Dot'], ['chief', 'MANAGER', null]] as const) {
      const phone = `09110000${n++}`;
      ids[name] = (await admin.call('POST', '/api/users', { fullName: name, phone, role, locationId: place ? branches[place] : null, password: pass })).data.id;
      staff[name] = await signIn(phone, pass);
      await staff[name]!.call('POST', '/api/auth/change-password', { currentPassword: pass, newPassword: 'my-own-password' });
    }
    await admin.call('PATCH', `/api/locations/${branches.Dejena}`, { paymentMethodIds: [money.Cash] });
    // Yesterday was closed with 10 loaves left, so the system knows the stock of today.
    const { addDays } = await import('../src/shared');
    const { dateOnly } = await import('../src/lib/dates');
    await db.dailyClose.create({
      data: { locationId: branches.Dejena!, businessDate: dateOnly(addDays(today, -1)), status: 'SUBMITTED', preparedById: ids.seller, lines: { create: [{ productId: product['ሕብሽቲ-1000']!, closing: 10 }] } },
    });
  });

  it('sells in bulk at a special price, only with permission and only what is there', async () => {
    const bread = product['ሕብሽቲ-1000']!;
    expect((await sell(staff.seller!, 'Dejena', 'BULK', [[bread, '2', '900']])).status).toBe(403); // a cashier keeps the list price
    expect((await sell(staff.seller!, 'One Dot', 'SINGLE', [[bread, '1', '1000']])).status).toBe(403);
    expect((await sell(staff.seller!, 'Dejena', 'BULK', [[bread, '2', '1000']], { customerName: null })).data.fields).toHaveProperty('customerName');
    const over = await sell(staff.seller!, 'Dejena', 'BULK', [[bread, '11', '1000']]);
    expect(over.data.message).toContain('only 10 available');
    const same = { id: id() };
    const first = await sell(staff.seller!, 'Dejena', 'SINGLE', [[bread, '1', '1000']], same);
    expect(first.status).toBe(201);
    expect((await sell(staff.seller!, 'Dejena', 'SINGLE', [[bread, '1', '1000']], same)).data.receiptNo).toBe(first.data.receiptNo);
    await admin.call('PUT', '/api/permissions/CASHIER', { permissions: ['products.view', 'prices.view', 'closes.submit', 'sales.create', 'sales.price', 'money.give'] });
    expect((await sell(staff.seller!, 'Dejena', 'BULK', [[bread, '4', '900']])).data.total).toBe('3600');
    const wrong = await sell(staff.seller!, 'Dejena', 'BULK', [[bread, '5', '900']]);
    expect((await staff.seller!.call('POST', `/api/sales/${wrong.data.id}/cancel`)).status).toBe(200);
    expect((await staff.other!.call('GET', `/api/sales/${wrong.data.id}`)).status).toBe(403);
  });

  it('closes the day with the receipts at their own price', async () => {
    const bread = product['ሕብሽቲ-1000']!;
    const close = (closing: string) => staff.seller!.call('POST', '/api/closes', {
      locationId: branches.Dejena, date: today, note: null, lines: [{ productId: bread, closing }], waste: [], payments: [{ paymentMethodId: money.Cash, amount: '6600' }], expenses: [],
    });
    const few = await close('7'); // 3 sold by count, but 5 have a receipt
    expect(few.data.message).toContain('5 sold with a receipt, but the count shows only 3 sold');
    const day = await staff.seller!.call('GET', `/api/closes/day?locationId=${branches.Dejena}&date=${today}`);
    expect(day.data.receipts).toEqual([{ paymentMethodId: money.Cash, total: '4600' }]);
    const closed = await close('3'); // 7 sold: 4 x 900, 1 x 1000 with a receipt, 2 x 1000 without
    expect(closed.status).toBe(201);
    expect(Number(closed.data.money.expected)).toBe(6600);
    expect(Number(closed.data.money.difference)).toBe(0);
    const list = await staff.chief!.call('GET', '/api/closes');
    expect(Number(list.data.rows.find((r: any) => r.id === closed.data.id).money.expected)).toBe(6600);
    const dashboard = await staff.chief!.call('GET', `/api/reports/dashboard?from=${today}&to=${today}`);
    expect(dashboard.data.branches.find((b: any) => b.name === 'Dejena')).toMatchObject({ sales: 6600, difference: 0, days: 1 });
  });

  it('follows the cash from the cashier to production and to the manager', async () => {
    expect(await held(staff.seller!, 'Dejena')).toBe(6600);
    expect((await staff.seller!.call('GET', '/api/money/held')).data).toHaveLength(1); // a cashier sees only the own branch
    const receivers = (await staff.seller!.call('GET', '/api/money/receivers')).data.map((u: any) => u.fullName);
    expect(receivers).toEqual(expect.arrayContaining(['maker', 'chief']));
    expect(receivers).not.toContain('other');
    const give = (c: Client, place: string, to: string, amount: string) => c.call('POST', '/api/money', { id: id(), locationId: branches[place], receiverId: ids[to], amount, note: null });
    expect((await give(staff.seller!, 'Dejena', 'other', '10')).status).toBe(400);
    expect((await give(staff.seller!, 'One Dot', 'chief', '10')).status).toBe(403);
    const a = await give(staff.seller!, 'Dejena', 'maker', '5000');
    expect((await staff.maker!.call('GET', '/api/reports/today')).data.cashToConfirm).toBe(1);
    expect((await staff.chief!.call('POST', `/api/money/${a.data.id}/receive`, { amount: '5000' })).status).toBe(403); // not given to this person
    expect((await staff.maker!.call('POST', `/api/money/${a.data.id}/receive`, { amount: '4900' })).status).toBe(200);
    expect((await staff.maker!.call('POST', `/api/money/${a.data.id}/receive`, { amount: '4900' })).status).toBe(409);
    expect(await held(staff.chief!, 'Dejena')).toBe(1700); // the missing 100 stays with the branch
    expect(await held(staff.chief!, 'Production')).toBe(4900);
    expect((await sell(staff.maker!, 'Production', 'BULK', [[product['ሕብሽቲ-1000']!, '10', '850']])).status).toBe(201);
    expect(await held(staff.chief!, 'Production')).toBe(13_400);
    const b = await give(staff.maker!, 'Production', 'chief', '13400');
    expect((await staff.maker!.call('POST', `/api/money/${b.data.id}/receive`, { amount: '13400' })).status).toBe(403); // never your own
    expect((await staff.chief!.call('POST', `/api/money/${b.data.id}/receive`, { amount: '13400' })).status).toBe(200);
    expect(await held(staff.chief!, 'Production')).toBe(0);
  });

  it('checks in and out only at the branch', async () => {
    const press = (what: string, body: object, c = staff.seller!) => c.call('POST', `/api/attendance/${what}`, body);
    expect((await press('check-in', at(0))).data.message).toContain('set this location on the map');
    expect((await admin.call('POST', '/api/locations', { name: 'No map', type: 'BRANCH', paymentMethodIds: [] })).status).toBe(400);
    expect((await admin.call('PATCH', `/api/locations/${branches.Dejena}`, { latitude: 13 })).status).toBe(400);
    expect((await admin.call('PATCH', `/api/locations/${branches.Dejena}`, { ...PLACE, radiusMeters: 150, maxAccuracyMeters: 100 })).status).toBe(200);
    expect((await press('check-in', at(151))).data.message).toBe('You are 151 m away from Dejena. Come within 150 m.');
    expect((await press('check-in', at(0, { accuracy: 101 }))).status).toBe(422);
    expect((await press('check-in', at(0, { capturedAt: new Date(Date.now() - 6 * 60_000).toISOString() }))).status).toBe(422);
    expect((await press('check-out', at(0))).status).toBe(409);
    const both = await Promise.all([press('check-in', at(149)), press('check-in', at(149))]); // pressed twice
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect(await db.attendance.count()).toBe(1);
    expect((await press('check-out', at(500))).status).toBe(422);
    expect((await staff.seller!.call('GET', '/api/attendance/me')).data.open.checkInDistance).toBe(149);
    expect((await press('check-out', at(10))).data.checkOutDistance).toBe(10);
    expect((await press('check-in', at(0), staff.chief!)).status).toBe(400); // a manager has no location

    // A forgotten check-out does not block the next day, and has no hours.
    await press('check-in', at(0));
    await db.attendance.updateMany({ where: { checkOutAt: null }, data: { checkInAt: new Date(Date.now() - 19 * 3_600_000) } });
    expect((await press('check-in', at(0))).status).toBe(200);
    expect(await db.attendance.count({ where: { missedCheckOut: true } })).toBe(1);

    expect((await staff.seller!.call('GET', `/api/attendance?date=${today}`)).status).toBe(403);
    for (const c of [staff.chief!, staff.maker!]) {
      const list = (await c.call('GET', `/api/attendance?date=${today}`)).data;
      expect(list.find((p: any) => p.fullName === 'seller').shifts).toHaveLength(3);
      expect(list.find((p: any) => p.fullName === 'other').shifts).toHaveLength(0);
    }
  });

  it('opens the new reports for the right people and prints every receipt in three languages', async () => {
    const q = `from=${today}&to=${today}`;
    const rows = async (c: Client, key: string) => (await c.call('GET', `/api/reports/${key}?${q}`)).data.rows;
    expect((await staff.maker!.call('GET', `/api/reports/money?${q}`)).status).toBe(403);
    expect((await staff.seller!.call('GET', `/api/reports/attendance?${q}`)).status).toBe(403);
    expect((await rows(staff.maker!, 'attendance')).map((r: any) => [r.by, r.branch])).toContainEqual(['seller', 'Dejena']); // production follows the cashiers
    expect((await rows(staff.maker!, 'handovers')).map((r: any) => r.difference)).toEqual([-100, 0]);
    expect(await rows(staff.chief!, 'receipts')).toHaveLength(3); // the cancelled one is left out

    const sale = await db.sale.findFirstOrThrow({ where: { kind: 'BULK' } });
    const handover = await db.handover.findFirstOrThrow();
    const transfer = await db.transfer.findFirstOrThrow();
    const close = await db.dailyClose.findFirstOrThrow({ where: { locationId: branches.Dejena!, businessDate: new Date(today) } });
    const paths = [
      `/api/sales/${sale.id}/file?`, `/api/money/${handover.id}/file?`, `/api/transfers/${transfer.id}/file?`, `/api/closes/${close.id}/file?`, '/api/products/file?',
      ...['receipts', 'handovers', 'attendance'].map((k) => `/api/reports/${k}?${q}`),
    ];
    for (const path of paths) {
      for (const lang of ['en', 'am', 'ti']) {
        const pdf = await staff.chief!.call('GET', `${path}&format=pdf&lang=${lang}`);
        expect(pdf.file.subarray(0, 5).toString(), path).toBe('%PDF-');
        const excel = await staff.chief!.call('GET', `${path}&format=xlsx&lang=${lang}`);
        expect(excel.file.subarray(0, 2).toString(), path).toBe('PK');
        if (process.env.SAVE_FILES) {
          const { writeFileSync } = await import('node:fs');
          const name = path.replace(/^\/api\//, '').replace(/[^a-z]+/g, '-').slice(0, 12) + lang;
          writeFileSync(`${process.env.SAVE_FILES}/${name}.pdf`, pdf.file);
          writeFileSync(`${process.env.SAVE_FILES}/${name}.xlsx`, excel.file);
        }
      }
    }
  });
});

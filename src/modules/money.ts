import { Router } from 'express';
import { z } from 'zod';
import { createHandoverSchema, receiveHandoverSchema } from '../shared';
import { Prisma } from '../generated/prisma/client';
import { audit } from '../lib/audit';
import { can, canAny, checkScope, locationScope, permissionsFor, type AuthUser } from '../lib/auth';
import { dateOnly, todayIso } from '../lib/dates';
import { db, type Tx } from '../lib/db';
import { handoverDocument } from '../lib/documents';
import { sendFile } from '../lib/files';
import { HttpError, body, idParam, notFound } from '../lib/http';
import { announceTo } from '../lib/live';

export const moneyRouter = Router();
moneyRouter.use(canAny('money.give', 'money.receive'));

export const handoverInclude = {
  location: { select: { id: true, name: true } },
  givenBy: { select: { id: true, fullName: true } },
  receiver: { select: { id: true, fullName: true, role: true } },
} satisfies Prisma.HandoverInclude;

// Receivers follow the cash of every location. Others see only their own.
const scopeOf = (user: AuthUser) => (user.permissions.includes('money.receive') ? null : locationScope(user));

// Cash that should still be at each location: counted at close (production: sold for cash), plus cash it received, minus cash it handed over.
// When less arrived than was given, the missing part stays with the giver.
async function held(scope: string | null) {
  const rows = await db.$queryRaw<{ id: string; name: string; type: 'BRANCH' | 'PRODUCTION'; held: string; waiting: string }[]>`
    SELECT l."id", l."name", l."type"::text AS type,
      (COALESCE((SELECT SUM(p."amount") FROM "Payment" p JOIN "PaymentMethod" m ON m."id" = p."paymentMethodId" AND m."type" = 'CASH'
          JOIN "DailyClose" d ON d."id" = p."dailyCloseId" AND d."status" <> 'OPEN'
          WHERE d."locationId" = l."id" AND d."businessDate" >= l."cashFrom"), 0)
      + COALESCE((SELECT SUM(s."total") FROM "Sale" s JOIN "PaymentMethod" m ON m."id" = s."paymentMethodId" AND m."type" = 'CASH'
          WHERE l."type" = 'PRODUCTION' AND s."locationId" = l."id" AND s."cancelledAt" IS NULL AND s."businessDate" >= l."cashFrom"), 0)
      + COALESCE((SELECT SUM(h."receivedAmount") FROM "Handover" h WHERE h."toLocationId" = l."id" AND h."status" = 'RECEIVED'), 0)
      - COALESCE((SELECT SUM(COALESCE(h."receivedAmount", h."amount")) FROM "Handover" h WHERE h."locationId" = l."id" AND h."status" <> 'CANCELLED'), 0))::text AS held,
      COALESCE((SELECT SUM(h."amount") FROM "Handover" h WHERE h."locationId" = l."id" AND h."status" = 'SENT'), 0)::text AS waiting
    FROM "Location" l WHERE l."isActive" ${scope ? Prisma.sql`AND l."id" = ${scope}` : Prisma.empty} ORDER BY l."type" DESC, l."name"`;
  return rows;
}

async function receiverRoles() {
  const roles = (['ADMIN', 'MANAGER', 'PRODUCTION', 'CASHIER'] as const);
  const allowed = await Promise.all(roles.map(permissionsFor));
  return roles.filter((_, i) => allowed[i]!.includes('money.receive'));
}

moneyRouter.get('/held', async (_req, res) => void res.json(await held(scopeOf(res.locals.user))));

moneyRouter.get('/receivers', can('money.give'), async (_req, res) => {
  res.json(await db.user.findMany({
    where: { isActive: true, role: { in: await receiverRoles() }, id: { not: res.locals.user.id } },
    select: { id: true, fullName: true, role: true }, orderBy: [{ role: 'asc' }, { fullName: 'asc' }],
  }));
});

moneyRouter.get('/', async (req, res) => {
  const q = z
    .object({ status: z.enum(['SENT', 'RECEIVED', 'CANCELLED']).optional(), page: z.coerce.number().int().min(1).max(100000).default(1) })
    .parse(req.query);
  const scope = scopeOf(res.locals.user);
  const where: Prisma.HandoverWhereInput = { status: q.status, ...(scope ? { locationId: scope } : {}) };
  const size = 50;
  const [total, rows] = await Promise.all([
    db.handover.count({ where }),
    db.handover.findMany({ where, include: handoverInclude, orderBy: { receiptNo: 'desc' }, skip: (q.page - 1) * size, take: size }),
  ]);
  res.json({ rows, page: q.page, pages: Math.max(1, Math.ceil(total / size)) });
});

moneyRouter.get('/:id/file', async (req, res) => {
  const handover = await db.handover.findUnique({ where: { id: idParam(req) }, include: handoverInclude });
  if (!handover) throw notFound('Handover');
  const scope = scopeOf(res.locals.user);
  if (scope && scope !== handover.locationId) throw new HttpError(403, 'This belongs to another location');
  await sendFile(req, res, handoverDocument(handover), `cash-${handover.receiptNo}`);
});

const tell = (event: 'money.sent' | 'money.changed', h: { locationId: string; receiverId: string }) =>
  announceTo(event, ['all', 'see:money', h.locationId], h.locationId, h.receiverId);

moneyRouter.post('/', can('money.give'), async (req, res) => {
  const input = body(createHandoverSchema, req);
  const actor = res.locals.user;
  checkScope(actor, input.locationId);
  const roles = await receiverRoles();
  const handover = await db.$transaction(async (tx) => {
    const repeated = await tx.handover.findUnique({ where: { id: input.id }, include: handoverInclude });
    if (repeated) {
      if (repeated.givenById !== actor.id) throw new HttpError(409, 'This handover already exists');
      return repeated;
    }
    const receiver = await tx.user.findUnique({ where: { id: input.receiverId } });
    if (!receiver?.isActive || !roles.includes(receiver.role) || receiver.id === actor.id) {
      throw new HttpError(400, 'Please check the highlighted fields', { receiverId: 'Choose who receives it' });
    }
    const place = await tx.location.findUnique({ where: { id: input.locationId } });
    if (!place) throw notFound('Location');
    const created = await tx.handover.create({
      data: {
        id: input.id, locationId: place.id, receiverId: receiver.id, toLocationId: receiver.locationId,
        amount: input.amount, note: input.note || null, givenById: actor.id, businessDate: dateOnly(todayIso()),
      },
      include: handoverInclude,
    });
    await audit(tx, {
      userId: actor.id, action: 'money.give', entity: 'Handover', entityId: created.id, label: `Cash ${created.receiptNo}`,
      after: { from: place.name, to: receiver.fullName, amount: created.amount },
    });
    return created;
  });
  tell('money.sent', handover);
  res.status(201).json(handover);
});

async function locked(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT "id" FROM "Handover" WHERE "id" = ${id} FOR UPDATE`;
  const found = await tx.handover.findUnique({ where: { id } });
  if (!found) throw notFound('Handover');
  return found;
}

// Only the person it was given to can say that it arrived.
moneyRouter.post('/:id/receive', can('money.receive'), async (req, res) => {
  const id = idParam(req);
  const { amount } = body(receiveHandoverSchema, req);
  const actor = res.locals.user;
  const handover = await db.$transaction(async (tx) => {
    const current = await locked(tx, id);
    if (current.receiverId !== actor.id) throw new HttpError(403, 'Only the person who receives the cash can confirm it');
    if (current.status !== 'SENT') throw new HttpError(409, current.status === 'RECEIVED' ? 'This cash is already confirmed' : 'This handover was cancelled');
    const saved = await tx.handover.update({ where: { id }, data: { status: 'RECEIVED', receivedAmount: amount, receivedAt: new Date() }, include: handoverInclude });
    await audit(tx, {
      userId: actor.id, action: 'money.receive', entity: 'Handover', entityId: id, label: `Cash ${saved.receiptNo}`, after: { given: saved.amount, received: saved.receivedAmount },
    });
    return saved;
  });
  tell('money.changed', handover);
  res.json(handover);
});

moneyRouter.post('/:id/cancel', can('money.give'), async (req, res) => {
  const id = idParam(req);
  const actor = res.locals.user;
  const handover = await db.$transaction(async (tx) => {
    const current = await locked(tx, id);
    if (current.givenById !== actor.id && actor.role !== 'ADMIN') throw new HttpError(403, 'Only the person who gave the cash can cancel it');
    if (current.status !== 'SENT') throw new HttpError(409, 'Only cash that is not confirmed yet can be cancelled');
    const saved = await tx.handover.update({ where: { id }, data: { status: 'CANCELLED' }, include: handoverInclude });
    await audit(tx, { userId: actor.id, action: 'money.cancel', entity: 'Handover', entityId: id, label: `Cash ${saved.receiptNo}` });
    return saved;
  });
  tell('money.changed', handover);
  res.json(handover);
});

// Corrects a wrong confirmation: the receiver counts again.
moneyRouter.post('/:id/undo-receive', can('closes.verify'), async (req, res) => {
  const id = idParam(req);
  const handover = await db.$transaction(async (tx) => {
    const current = await locked(tx, id);
    if (current.status !== 'RECEIVED') throw new HttpError(409, 'This cash is not confirmed');
    const saved = await tx.handover.update({ where: { id }, data: { status: 'SENT', receivedAmount: null, receivedAt: null }, include: handoverInclude });
    await audit(tx, { userId: res.locals.user.id, action: 'money.undoReceive', entity: 'Handover', entityId: id, label: `Cash ${saved.receiptNo}`, after: { removed: current.receivedAmount } });
    return saved;
  });
  tell('money.changed', handover);
  res.json(handover);
});

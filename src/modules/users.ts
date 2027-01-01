import argon2 from 'argon2';
import { Router } from 'express';
import { LOCATION_ROLES, createUserSchema, resetPasswordSchema, updateUserSchema, type Role } from '../shared';
import { audit } from '../lib/audit';
import { can, type AuthUser } from '../lib/auth';
import { db, type Tx } from '../lib/db';
import { HttpError, body, idParam, notFound } from '../lib/http';

export const usersRouter = Router();
usersRouter.use(can('users.manage'));

const select = {
  id: true, fullName: true, phone: true, role: true, isActive: true, locationId: true,
  mustChangePassword: true, location: { select: { name: true } },
} as const;

// Only an admin can create, change or promote someone to admin.
function guardAdmin(actor: AuthUser, ...roles: (Role | undefined)[]) {
  if (actor.role !== 'ADMIN' && roles.includes('ADMIN')) throw new HttpError(403, 'Only an admin can manage admin accounts');
}

async function checkLocation(tx: Tx, role: Role, locationId: string | null) {
  if (!LOCATION_ROLES.includes(role)) return null;
  const needed = role === 'PRODUCTION' ? 'PRODUCTION' : 'BRANCH';
  const location = locationId ? await tx.location.findUnique({ where: { id: locationId } }) : null;
  if (location?.type !== needed) {
    throw new HttpError(400, 'Please check the highlighted fields', {
      locationId: needed === 'BRANCH' ? 'Choose a branch for this cashier' : 'Choose a production location',
    });
  }
  return location.id;
}

usersRouter.get('/', async (_req, res) => {
  res.json(await db.user.findMany({ select, orderBy: [{ isActive: 'desc' }, { fullName: 'asc' }] }));
});

usersRouter.post('/', async (req, res) => {
  const { password, ...input } = body(createUserSchema, req);
  const actor = res.locals.user;
  guardAdmin(actor, input.role);
  const passwordHash = await argon2.hash(password);
  const user = await db.$transaction(async (tx) => {
    const locationId = await checkLocation(tx, input.role, input.locationId);
    const created = await tx.user.create({ data: { ...input, locationId, passwordHash, mustChangePassword: true }, select });
    await audit(tx, { userId: actor.id, action: 'user.create', entity: 'User', entityId: created.id, label: created.fullName, after: created });
    return created;
  });
  res.status(201).json(user);
});

usersRouter.patch('/:id', async (req, res) => {
  const id = idParam(req);
  const input = body(updateUserSchema, req);
  const actor = res.locals.user;
  const user = await db.$transaction(async (tx) => {
    const before = await tx.user.findUnique({ where: { id }, select });
    if (!before) throw notFound('User');
    guardAdmin(actor, before.role, input.role);
    // Nobody can lock themselves out, so at least one working admin always remains.
    if (id === actor.id && (input.isActive === false || (input.role && input.role !== before.role))) {
      throw new HttpError(400, 'You cannot change your own role or switch off your own account');
    }
    const role = input.role ?? before.role;
    const locationId = await checkLocation(tx, role, input.locationId === undefined ? before.locationId : input.locationId);
    const after = await tx.user.update({ where: { id }, data: { ...input, locationId }, select });
    if (!after.isActive) await tx.session.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } });
    await audit(tx, { userId: actor.id, action: 'user.update', entity: 'User', entityId: id, label: after.fullName, before, after });
    return after;
  });
  res.json(user);
});

// Sets a temporary password and signs the user out everywhere.
usersRouter.post('/:id/reset-password', async (req, res) => {
  const id = idParam(req);
  const { password } = body(resetPasswordSchema, req);
  const actor = res.locals.user;
  if (id === actor.id) throw new HttpError(400, 'Use "My account" to change your own password');
  const passwordHash = await argon2.hash(password);
  await db.$transaction(async (tx) => {
    const user = await tx.user.findUnique({ where: { id }, select });
    if (!user) throw notFound('User');
    guardAdmin(actor, user.role);
    await tx.user.update({ where: { id }, data: { passwordHash, mustChangePassword: true } });
    await tx.session.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } });
    await audit(tx, { userId: actor.id, action: 'user.resetPassword', entity: 'User', entityId: id, label: user.fullName });
  });
  res.status(204).end();
});

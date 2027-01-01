import { Router } from 'express';
import { z } from 'zod';
import { PERMISSION_KEYS, ROLES, ROLE_LABELS, rolePermissionsSchema } from '../shared';
import { audit } from '../lib/audit';
import { adminOnly, can, forgetPermissions, permissionsFor } from '../lib/auth';
import { db } from '../lib/db';
import { body, idParam } from '../lib/http';

export const systemRouter = Router();

systemRouter.get('/permissions', adminOnly, async (_req, res) => {
  res.json(Object.fromEntries(await Promise.all(ROLES.map(async (role) => [role, await permissionsFor(role)] as const))));
});

systemRouter.put('/permissions/:role', adminOnly, async (req, res) => {
  const role = z.enum(['MANAGER', 'PRODUCTION', 'CASHIER']).parse(req.params.role);
  const granted = new Set(body(rolePermissionsSchema, req).permissions);
  const permissions = PERMISSION_KEYS.filter((key) => granted.has(key));
  await db.$transaction(async (tx) => {
    const before = (await tx.rolePermission.findMany({ where: { role } })).map((r) => r.permission).sort();
    await tx.rolePermission.deleteMany({ where: { role } });
    await tx.rolePermission.createMany({ data: permissions.map((permission) => ({ role, permission })) });
    await audit(tx, { userId: res.locals.user.id, action: 'permissions.update', entity: 'Role', entityId: role, label: ROLE_LABELS[role], before, after: [...permissions].sort() });
  });
  forgetPermissions();
  res.json(permissions);
});

systemRouter.get('/sessions', adminOnly, async (_req, res) => {
  const sessions = await db.session.findMany({
    where: { revokedAt: null, expiresAt: { gt: new Date() } },
    select: { id: true, userAgent: true, createdAt: true, rotatedAt: true, user: { select: { fullName: true, role: true } } },
    orderBy: { rotatedAt: 'desc' },
    take: 200,
  });
  res.json(sessions.map((s) => ({ ...s, current: s.id === res.locals.user.sessionId })));
});

systemRouter.delete('/sessions/:id', adminOnly, async (req, res) => {
  const id = idParam(req);
  await db.$transaction(async (tx) => {
    const session = await tx.session.update({ where: { id }, data: { revokedAt: new Date() }, include: { user: true } });
    await audit(tx, { userId: res.locals.user.id, action: 'session.revoke', entity: 'User', entityId: session.userId, label: session.user.fullName });
  });
  res.status(204).end();
});

systemRouter.get('/audit', can('audit.view'), async (req, res) => {
  const { page, entity } = z
    .object({ page: z.coerce.number().int().min(1).max(100000).default(1), entity: z.string().max(40).optional() })
    .parse(req.query);
  const where = entity ? { entity } : {};
  const size = 50;
  const [total, rows] = await Promise.all([
    db.auditLog.count({ where }),
    db.auditLog.findMany({
      where,
      include: { user: { select: { fullName: true } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * size,
      take: size,
    }),
  ]);
  res.json({ rows, page, pages: Math.max(1, Math.ceil(total / size)) });
});

import argon2 from 'argon2';
import { Router, type Request, type Response } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { changePasswordSchema, loginSchema, phone } from '../shared';
import { audit } from '../lib/audit';
import { SESSION_MS, clearCookies, hashToken, newToken, requireAuth, sameHash, setAccessCookie, setRefreshCookie } from '../lib/auth';
import { db } from '../lib/db';
import { HttpError, body } from '../lib/http';

export const authRouter = Router();

const REUSE_GRACE_MS = 30_000;
const phoneOf = (req: Request) => phone.safeParse(req.body?.phone).data ?? '';
const limitLogins = (limit: number, keyGenerator: (req: Request) => string) => rateLimit({
  windowMs: 15 * 60 * 1000,
  limit,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator,
  message: { message: 'Too many attempts. Wait 15 minutes and try again.' },
});
// The second limit also stops someone who changes or fakes the network address.
const loginLimiter = [limitLogins(10, (req) => `${ipKeyGenerator(req.ip ?? '')}|${phoneOf(req)}`), limitLogins(30, (req) => phoneOf(req) || ipKeyGenerator(req.ip ?? ''))];
// Checked when the phone number is unknown, so the answer takes the same time.
const dummyHash = argon2.hash(newToken());

authRouter.post('/login', ...loginLimiter, async (req: Request, res: Response) => {
  const input = body(loginSchema, req);
  const user = await db.user.findUnique({ where: { phone: input.phone } });
  const valid = await argon2.verify(user?.passwordHash ?? (await dummyHash), input.password);
  if (!user || !valid || !user.isActive) throw new HttpError(401, 'Phone number or password is wrong');

  const token = newToken();
  const session = await db.$transaction(async (tx) => {
    await tx.session.deleteMany({ where: { userId: user.id, expiresAt: { lt: new Date() } } });
    const created = await tx.session.create({
      data: {
        userId: user.id,
        refreshTokenHash: hashToken(token),
        userAgent: req.get('user-agent')?.slice(0, 300),
        expiresAt: new Date(Date.now() + SESSION_MS),
      },
    });
    await audit(tx, { userId: user.id, action: 'auth.login', entity: 'User', entityId: user.id });
    return created;
  });
  await setAccessCookie(res, user.id, session.id);
  setRefreshCookie(res, session.id, token);
  res.status(204).end();
});

authRouter.post('/refresh', async (req, res) => {
  const [sessionId, token] = String(req.cookies?.dot_refresh ?? '').split('.');
  const session = sessionId && token ? await db.session.findUnique({ where: { id: sessionId }, include: { user: true } }) : null;
  if (!session || !token || session.revokedAt || session.expiresAt < new Date() || !session.user.isActive) {
    clearCookies(res);
    throw new HttpError(401, 'Please sign in');
  }

  const hash = hashToken(token);
  if (sameHash(hash, session.refreshTokenHash)) {
    const next = newToken();
    // The old hash in "where" lets only one of two simultaneous requests replace the token.
    const { count } = await db.session.updateMany({
      where: { id: session.id, refreshTokenHash: hash, revokedAt: null },
      data: { refreshTokenHash: hashToken(next), previousTokenHash: hash, rotatedAt: new Date(), expiresAt: new Date(Date.now() + SESSION_MS) },
    });
    if (count === 1) setRefreshCookie(res, session.id, next);
  } else if (!sameHash(hash, session.previousTokenHash) || Date.now() - session.rotatedAt.getTime() > REUSE_GRACE_MS) {
    // An old token came back late. It may be stolen, so end this session.
    await db.session.update({ where: { id: session.id }, data: { revokedAt: new Date() } });
    clearCookies(res);
    throw new HttpError(401, 'Please sign in');
  }
  await setAccessCookie(res, session.userId, session.id);
  res.status(204).end();
});

authRouter.post('/logout', async (req, res) => {
  const [sessionId, token] = String(req.cookies?.dot_refresh ?? '').split('.');
  if (sessionId && token) {
    await db.session.updateMany({ where: { id: sessionId, refreshTokenHash: hashToken(token) }, data: { revokedAt: new Date() } });
  }
  clearCookies(res);
  res.status(204).end();
});

authRouter.get('/me', requireAuth, (_req, res) => {
  const { sessionId: _sessionId, ...user } = res.locals.user;
  res.json(user);
});

authRouter.post('/change-password', requireAuth, async (req, res) => {
  const input = body(changePasswordSchema, req);
  const { id, sessionId } = res.locals.user;
  const user = await db.user.findUniqueOrThrow({ where: { id } });
  if (!(await argon2.verify(user.passwordHash, input.currentPassword))) {
    throw new HttpError(400, 'Please check the highlighted fields', { currentPassword: 'This password is wrong' });
  }
  const passwordHash = await argon2.hash(input.newPassword);
  await db.$transaction(async (tx) => {
    await tx.user.update({ where: { id }, data: { passwordHash, mustChangePassword: false } });
    await tx.session.updateMany({ where: { userId: id, revokedAt: null, id: { not: sessionId } }, data: { revokedAt: new Date() } });
    await audit(tx, { userId: id, action: 'auth.changePassword', entity: 'User', entityId: id });
  });
  res.status(204).end();
});

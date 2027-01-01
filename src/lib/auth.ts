import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { CookieOptions, RequestHandler, Response } from 'express';
import { SignJWT, jwtVerify } from 'jose';
import { LOCATION_ROLES, PERMISSION_KEYS, type Permission, type Role } from '../shared';
import { env } from '../env';
import { db } from './db';
import { HttpError } from './http';

export type AuthUser = {
  id: string;
  sessionId: string;
  fullName: string;
  phone: string;
  role: Role;
  location: { id: string; name: string } | null;
  mustChangePassword: boolean;
  permissions: Permission[];
};

declare global {
  namespace Express {
    interface Locals {
      user: AuthUser;
    }
  }
}

const ACCESS_SECONDS = 15 * 60;
export const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const secret = new TextEncoder().encode(env.JWT_SECRET);
const cookie: CookieOptions = { httpOnly: true, sameSite: 'lax', secure: env.WEB_ORIGIN.startsWith('https://') };

export const newToken = () => randomBytes(32).toString('base64url');
export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
export const sameHash = (a: string, b: string | null) => !!b && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export async function setAccessCookie(res: Response, userId: string, sessionId: string) {
  const jwt = await new SignJWT({ sid: sessionId })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(userId)
    .setIssuedAt()
    .setExpirationTime(`${ACCESS_SECONDS}s`)
    .sign(secret);
  res.cookie('dot_access', jwt, { ...cookie, path: '/', maxAge: ACCESS_SECONDS * 1000 });
}

export function setRefreshCookie(res: Response, sessionId: string, token: string) {
  res.cookie('dot_refresh', `${sessionId}.${token}`, { ...cookie, path: '/api/auth', maxAge: SESSION_MS });
}

export function clearCookies(res: Response) {
  res.clearCookie('dot_access', { ...cookie, path: '/' });
  res.clearCookie('dot_refresh', { ...cookie, path: '/api/auth' });
}

// Asked on every request, so the answer is remembered for a short time. Saving the Permissions page forgets it at once.
const remembered = new Map<Role, { until: number; permissions: Permission[] }>();
export const forgetPermissions = () => remembered.clear();

export async function permissionsFor(role: Role): Promise<Permission[]> {
  if (role === 'ADMIN') return [...PERMISSION_KEYS];
  const known = remembered.get(role);
  if (known && known.until > Date.now()) return known.permissions;
  const rows = await db.rolePermission.findMany({ where: { role } });
  const granted = new Set(rows.map((r) => r.permission));
  const permissions = PERMISSION_KEYS.filter((key) => granted.has(key));
  remembered.set(role, { until: Date.now() + 30_000, permissions });
  return permissions;
}

// The JWT proves who is asking. The session is also checked in the database on every request,
// so signing out a device or switching off a user works immediately.
export async function authenticate(token: unknown): Promise<AuthUser> {
  if (typeof token !== 'string') throw new HttpError(401, 'Please sign in');
  const payload = await jwtVerify(token, secret, { algorithms: ['HS256'] }).then((r) => r.payload).catch(() => null);
  if (!payload?.sub || typeof payload.sid !== 'string') throw new HttpError(401, 'Please sign in');

  // One query instead of three: this runs before every answer.
  const [user] = await db.$queryRaw<(Omit<AuthUser, 'location' | 'permissions' | 'sessionId'> & { locationId: string | null; locationName: string | null })[]>`
    SELECT u."id", u."fullName", u."phone", u."role"::text AS role, u."mustChangePassword", l."id" AS "locationId", l."name" AS "locationName"
    FROM "Session" s JOIN "User" u ON u."id" = s."userId" LEFT JOIN "Location" l ON l."id" = u."locationId"
    WHERE s."id" = ${payload.sid} AND s."userId" = ${payload.sub} AND s."revokedAt" IS NULL AND s."expiresAt" > (now() AT TIME ZONE 'UTC') AND u."isActive"`;
  if (!user) throw new HttpError(401, 'Please sign in');

  return {
    id: user.id,
    sessionId: payload.sid,
    fullName: user.fullName,
    phone: user.phone,
    role: user.role,
    location: user.locationId ? { id: user.locationId, name: user.locationName! } : null,
    mustChangePassword: user.mustChangePassword,
    permissions: await permissionsFor(user.role),
  };
}

export const requireAuth: RequestHandler = async (req, res, next) => {
  res.locals.user = await authenticate(req.cookies?.dot_access);
  next();
};

// A temporary password opens nothing except the "choose a new password" screen.
export const requireNewPasswordDone: RequestHandler = (_req, res, next) => {
  if (res.locals.user.mustChangePassword) throw new HttpError(403, 'Choose a new password first');
  next();
};

export const can = (permission: Permission): RequestHandler => (_req, res, next) => {
  if (!res.locals.user.permissions.includes(permission)) throw new HttpError(403, 'You do not have permission for this');
  next();
};

export const canAny = (...permissions: Permission[]): RequestHandler => (_req, res, next) => {
  if (!permissions.some((p) => res.locals.user.permissions.includes(p))) throw new HttpError(403, 'You do not have permission for this');
  next();
};

export const adminOnly: RequestHandler = (_req, res, next) => {
  if (res.locals.user.role !== 'ADMIN') throw new HttpError(403, 'Only an admin can do this');
  next();
};

// Stops a cashier or production account from working for another location.
export function checkScope(user: AuthUser, ...locationIds: string[]) {
  const scope = locationScope(user);
  if (scope && !locationIds.includes(scope)) throw new HttpError(403, 'This belongs to another location');
}

// null = may see every location. Cashier and production accounts see only their own.
export const locationScope = (user: AuthUser): string | null =>
  LOCATION_ROLES.includes(user.role) ? (user.location?.id ?? 'none') : null;

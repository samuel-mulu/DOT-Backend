import { Router } from 'express';
import { z } from 'zod';
import { LOCATION_ROLES, MAX_SHIFT_HOURS, isoDate, positionSchema } from '../shared';
import { audit } from '../lib/audit';
import { can } from '../lib/auth';
import { dateOnly, todayIso } from '../lib/dates';
import { db, type Tx } from '../lib/db';
import { checkPosition } from '../lib/geo';
import { HttpError, body } from '../lib/http';
import { announceTo } from '../lib/live';

export const attendanceRouter = Router();

const shift = { id: true, workDate: true, checkInAt: true, checkInDistance: true, checkOutAt: true, checkOutDistance: true, missedCheckOut: true, location: { select: { name: true } } } as const;
const oldest = () => new Date(Date.now() - MAX_SHIFT_HOURS * 3_600_000);

// Two quick presses, or two phones, wait for each other here.
const lockUser = (tx: Tx, id: string) => tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${id} FOR UPDATE`;

attendanceRouter.get('/me', async (_req, res) => {
  const user = res.locals.user;
  const [place, shifts] = await Promise.all([
    user.location ? db.location.findUnique({ where: { id: user.location.id }, select: { name: true, latitude: true, radiusMeters: true } }) : null,
    db.attendance.findMany({
      where: { userId: user.id, OR: [{ workDate: dateOnly(todayIso()) }, { checkOutAt: null, missedCheckOut: false, checkInAt: { gte: oldest() } }] },
      select: shift, orderBy: { checkInAt: 'asc' },
    }),
  ]);
  res.json({
    place: place && { name: place.name, radiusMeters: place.radiusMeters, ready: place.latitude !== null },
    open: shifts.find((s) => !s.checkOutAt && !s.missedCheckOut && s.checkInAt >= oldest()) ?? null,
    shifts,
  });
});

attendanceRouter.post('/check-in', async (req, res) => {
  const position = body(positionSchema, req);
  const user = res.locals.user;
  const locationId = user.location?.id;
  if (!locationId) throw new HttpError(400, 'Your account has no location');
  const saved = await db.$transaction(async (tx) => {
    await lockUser(tx, user.id);
    const place = await tx.location.findUniqueOrThrow({ where: { id: locationId } });
    const proof = checkPosition(position, place);
    const open = await tx.attendance.findFirst({ where: { userId: user.id, checkOutAt: null, missedCheckOut: false }, select: shift });
    if (open && open.checkInAt >= oldest()) return open;
    if (open) await tx.attendance.update({ where: { id: open.id }, data: { missedCheckOut: true } });
    const created = await tx.attendance.create({
      data: { userId: user.id, locationId, workDate: dateOnly(todayIso()), checkInAt: new Date(), checkInDistance: proof.distance, checkInAccuracy: proof.accuracy },
      select: shift,
    });
    await audit(tx, { userId: user.id, action: 'attendance.checkIn', entity: 'Attendance', entityId: created.id, label: user.fullName, after: { at: place.name, meters: proof.distance } });
    return created;
  });
  announceTo('attendance.changed', ['all', 'see:attendance'], locationId);
  res.json(saved);
});

attendanceRouter.post('/check-out', async (req, res) => {
  const position = body(positionSchema, req);
  const user = res.locals.user;
  const saved = await db.$transaction(async (tx) => {
    await lockUser(tx, user.id);
    const open = await tx.attendance.findFirst({ where: { userId: user.id, checkOutAt: null, missedCheckOut: false, checkInAt: { gte: oldest() } }, include: { location: true } });
    if (!open) throw new HttpError(409, 'You are not checked in');
    const proof = checkPosition(position, open.location);
    const done = await tx.attendance.update({
      where: { id: open.id }, data: { checkOutAt: new Date(), checkOutDistance: proof.distance, checkOutAccuracy: proof.accuracy }, select: shift,
    });
    await audit(tx, { userId: user.id, action: 'attendance.checkOut', entity: 'Attendance', entityId: open.id, label: user.fullName, after: { at: open.location.name, meters: proof.distance } });
    return done;
  });
  announceTo('attendance.changed', ['all', 'see:attendance']);
  res.json(saved);
});

// Everyone who works at a location, with the shifts of one day. People without a shift are listed too.
attendanceRouter.get('/', can('attendance.view'), async (req, res) => {
  const { date } = z.object({ date: isoDate }).parse(req.query);
  const day = dateOnly(date);
  const people = await db.user.findMany({
    where: { OR: [{ isActive: true, role: { in: [...LOCATION_ROLES] } }, { attendances: { some: { workDate: day } } }] },
    select: { id: true, fullName: true, role: true, location: { select: { id: true, name: true } }, attendances: { where: { workDate: day }, select: shift, orderBy: { checkInAt: 'asc' } } },
    orderBy: [{ location: { name: 'asc' } }, { fullName: 'asc' }],
  });
  const limit = oldest();
  res.json(people.map(({ attendances, ...person }) => ({
    ...person, shifts: attendances.map((s) => ({ ...s, missedCheckOut: s.missedCheckOut || (!s.checkOutAt && s.checkInAt < limit) })),
  })));
});

import { Router } from 'express';
import { z } from 'zod';
import {
  categorySchema, createLocationSchema, createPaymentMethodSchema, createWasteReasonSchema,
  standardsSchema, updateLocationSchema, updatePaymentMethodSchema, updateWasteReasonSchema,
} from '../shared';
import { audit } from '../lib/audit';
import { can, canAny, locationScope } from '../lib/auth';
import { db } from '../lib/db';
import { HttpError, body, idParam, notFound } from '../lib/http';

export const settingsRouter = Router();
const order = [{ sortOrder: 'asc' }, { name: 'asc' }] as const;

// ---------- Locations ----------

const locationSelect = {
  id: true, name: true, type: true, isActive: true, address: true, latitude: true, longitude: true, radiusMeters: true, maxAccuracyMeters: true,
  paymentMethods: { select: { paymentMethod: { select: { id: true, name: true, isActive: true } } } },
} as const;

// Only the names, for filters and forms of people who work at one place.
settingsRouter.get('/places', async (_req, res) => {
  res.json(await db.location.findMany({ where: { isActive: true }, select: { id: true, name: true, type: true }, orderBy: [{ type: 'asc' }, { name: 'asc' }] }));
});

// Finds an address for the map. The server asks, so the browser of the user is not known to the map service.
let lastSearch = 0;
settingsRouter.get('/geo/search', can('locations.manage'), async (req, res) => {
  const { q } = z.object({ q: z.string().trim().min(3).max(200) }).parse(req.query);
  const now = Date.now();
  lastSearch = Math.max(now, lastSearch + 1100); // the service allows one question per second
  await new Promise((done) => setTimeout(done, lastSearch - now));
  const url = `https://nominatim.openstreetmap.org/search?${new URLSearchParams({ q, format: 'json', limit: '5' })}`;
  const found = await fetch(url, { headers: { 'user-agent': 'branch-map/1.0', 'accept-language': 'en' }, signal: AbortSignal.timeout(8000) })
    .then((r) => (r.ok ? (r.json() as Promise<{ display_name: string; lat: string; lon: string }[]>) : null)).catch(() => null);
  if (!found) throw new HttpError(502, 'The address search is not answering. Move the pin on the map instead.');
  res.json(found.map((f) => ({ name: f.display_name, latitude: Number(f.lat), longitude: Number(f.lon) })));
});

settingsRouter.get('/locations', async (_req, res) => {
  const scope = locationScope(res.locals.user);
  res.json(await db.location.findMany({
    where: scope ? { id: scope } : {},
    select: locationSelect,
    orderBy: [{ type: 'asc' }, { name: 'asc' }],
  }));
});

settingsRouter.post('/locations', can('locations.manage'), async (req, res) => {
  const { paymentMethodIds, ...data } = body(createLocationSchema, req);
  const location = await db.$transaction(async (tx) => {
    const created = await tx.location.create({
      data: { ...data, paymentMethods: { create: data.type === 'BRANCH' ? paymentMethodIds.map((paymentMethodId) => ({ paymentMethodId })) : [] } },
      select: locationSelect,
    });
    await audit(tx, { userId: res.locals.user.id, action: 'location.create', entity: 'Location', entityId: created.id, label: created.name, after: created });
    return created;
  });
  res.status(201).json(location);
});

settingsRouter.patch('/locations/:id', can('locations.manage'), async (req, res) => {
  const id = idParam(req);
  const { paymentMethodIds, ...data } = body(updateLocationSchema, req);
  const location = await db.$transaction(async (tx) => {
    const before = await tx.location.findUnique({ where: { id }, select: locationSelect });
    if (!before) throw notFound('Location');
    if (data.isActive === false && (await tx.user.count({ where: { locationId: id, isActive: true } })) > 0) {
      throw new HttpError(400, 'Move or switch off the users of this location first');
    }
    const after = await tx.location.update({
      where: { id },
      data: {
        ...data,
        ...(paymentMethodIds && before.type === 'BRANCH'
          ? { paymentMethods: { deleteMany: {}, create: paymentMethodIds.map((paymentMethodId) => ({ paymentMethodId })) } }
          : {}),
      },
      select: locationSelect,
    });
    await audit(tx, { userId: res.locals.user.id, action: 'location.update', entity: 'Location', entityId: id, label: after.name, before, after });
    return after;
  });
  res.json(location);
});

// ---------- Standard quantities ----------

// Production reads these to fill in a new delivery.
settingsRouter.get('/locations/:id/standards', canAny('standards.manage', 'transfers.create'), async (req, res) => {
  const locationId = idParam(req);
  const scope = locationScope(res.locals.user);
  if (scope && scope !== locationId && res.locals.user.role !== 'PRODUCTION') throw notFound('Location');
  res.json(await db.standardQuantity.findMany({ where: { locationId }, select: { productId: true, quantity: true } }));
});

settingsRouter.put('/locations/:id/standards', can('standards.manage'), async (req, res) => {
  const locationId = idParam(req);
  const scope = locationScope(res.locals.user);
  if (scope && scope !== locationId) throw notFound('Location');
  const { items } = body(standardsSchema, req);
  await db.$transaction(async (tx) => {
    const location = await tx.location.findUnique({ where: { id: locationId } });
    if (location?.type !== 'BRANCH') throw notFound('Branch');
    const before = await tx.standardQuantity.findMany({ where: { locationId } });
    await tx.standardQuantity.deleteMany({ where: { locationId } });
    await tx.standardQuantity.createMany({
      data: items.filter((i) => Number(i.quantity) > 0).map((i) => ({ ...i, locationId })),
    });
    await audit(tx, { userId: res.locals.user.id, action: 'standards.update', entity: 'Location', entityId: locationId, label: location.name, before, after: items });
  });
  res.status(204).end();
});

// ---------- Categories ----------

settingsRouter.get('/categories', can('products.view'), async (_req, res) => {
  res.json(await db.category.findMany({ orderBy: [...order] }));
});

settingsRouter.post('/categories', can('products.manage'), async (req, res) => {
  const data = body(categorySchema, req);
  const row = await db.$transaction(async (tx) => {
    const created = await tx.category.create({ data });
    await audit(tx, { userId: res.locals.user.id, action: 'category.create', entity: 'Category', entityId: created.id, label: created.name, after: created });
    return created;
  });
  res.status(201).json(row);
});

// ---------- Payment methods ----------

settingsRouter.get('/payment-methods', async (_req, res) => {
  res.json(await db.paymentMethod.findMany({ orderBy: [...order] }));
});

settingsRouter.post('/payment-methods', can('paymentMethods.manage'), async (req, res) => {
  const data = body(createPaymentMethodSchema, req);
  const row = await db.$transaction(async (tx) => {
    const created = await tx.paymentMethod.create({ data });
    await audit(tx, { userId: res.locals.user.id, action: 'paymentMethod.create', entity: 'PaymentMethod', entityId: created.id, label: created.name, after: created });
    return created;
  });
  res.status(201).json(row);
});

settingsRouter.patch('/payment-methods/:id', can('paymentMethods.manage'), async (req, res) => {
  const id = idParam(req);
  const data = body(updatePaymentMethodSchema, req);
  const row = await db.$transaction(async (tx) => {
    const before = await tx.paymentMethod.findUnique({ where: { id } });
    const after = await tx.paymentMethod.update({ where: { id }, data });
    await audit(tx, { userId: res.locals.user.id, action: 'paymentMethod.update', entity: 'PaymentMethod', entityId: id, label: after.name, before, after });
    return after;
  });
  res.json(row);
});

// ---------- Waste reasons ----------

settingsRouter.get('/waste-reasons', async (_req, res) => {
  res.json(await db.wasteReason.findMany({ orderBy: [...order] }));
});

settingsRouter.post('/waste-reasons', can('wasteReasons.manage'), async (req, res) => {
  const data = body(createWasteReasonSchema, req);
  const row = await db.$transaction(async (tx) => {
    const created = await tx.wasteReason.create({ data });
    await audit(tx, { userId: res.locals.user.id, action: 'wasteReason.create', entity: 'WasteReason', entityId: created.id, label: created.name, after: created });
    return created;
  });
  res.status(201).json(row);
});

settingsRouter.patch('/waste-reasons/:id', can('wasteReasons.manage'), async (req, res) => {
  const id = idParam(req);
  const data = body(updateWasteReasonSchema, req);
  const row = await db.$transaction(async (tx) => {
    const before = await tx.wasteReason.findUnique({ where: { id } });
    const after = await tx.wasteReason.update({ where: { id }, data });
    await audit(tx, { userId: res.locals.user.id, action: 'wasteReason.update', entity: 'WasteReason', entityId: id, label: after.name, before, after });
    return after;
  });
  res.json(row);
});

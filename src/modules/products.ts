import { Router } from 'express';
import { createProductSchema, setPriceSchema, updateProductSchema } from '../shared';
import { audit } from '../lib/audit';
import { can, locationScope, type AuthUser } from '../lib/auth';
import { dateOnly, todayIso } from '../lib/dates';
import { db } from '../lib/db';
import { priceList } from '../lib/documents';
import { ethName, sendFile } from '../lib/files';
import { HttpError, body, idParam, notFound } from '../lib/http';

export const productsRouter = Router();

// Each product comes with today's general price and today's price for each branch that has its own.
async function productsWithPrices(user: AuthUser) {
  const products = await db.product.findMany({
    include: { category: { select: { name: true } } },
    orderBy: [{ category: { sortOrder: 'asc' } }, { sortOrder: 'asc' }, { name: 'asc' }],
  });
  if (!user.permissions.includes('prices.view')) {
    return products.map((p) => ({ ...p, price: null, branchPrices: [] }));
  }

  const scope = locationScope(user);
  const latest = await db.productPrice.findMany({
    where: { effectiveFrom: { lte: dateOnly(todayIso()) }, ...(scope ? { OR: [{ locationId: null }, { locationId: scope }] } : {}) },
    distinct: ['productId', 'locationId'],
    orderBy: { effectiveFrom: 'desc' },
    include: { location: { select: { name: true } } },
  });
  const byProduct = Map.groupBy(latest, (row) => row.productId);
  return products.map((p) => {
    const rows = byProduct.get(p.id) ?? [];
    return {
      ...p,
      price: rows.find((r) => r.locationId === null)?.price ?? null,
      branchPrices: rows
        .filter((r) => r.locationId !== null && r.price !== null)
        .map((r) => ({ locationId: r.locationId, name: r.location?.name, price: r.price })),
    };
  });
}
productsRouter.get('/', can('products.view'), async (_req, res) => void res.json(await productsWithPrices(res.locals.user)));

productsRouter.get('/file', can('products.view'), async (req, res) => {
  const rows = (await productsWithPrices(res.locals.user)).filter((p) => p.isActive);
  await sendFile(req, res, priceList(rows, res.locals.user.permissions.includes('prices.view'), todayIso()), `prices-${ethName(todayIso())}`);
});

productsRouter.post('/', can('products.manage'), async (req, res) => {
  const data = body(createProductSchema, req);
  const product = await db.$transaction(async (tx) => {
    const created = await tx.product.create({ data });
    await audit(tx, { userId: res.locals.user.id, action: 'product.create', entity: 'Product', entityId: created.id, label: created.name, after: created });
    return created;
  });
  res.status(201).json(product);
});

productsRouter.patch('/:id', can('products.manage'), async (req, res) => {
  const id = idParam(req);
  const data = body(updateProductSchema, req);
  const product = await db.$transaction(async (tx) => {
    const before = await tx.product.findUnique({ where: { id } });
    const after = await tx.product.update({ where: { id }, data });
    await audit(tx, { userId: res.locals.user.id, action: 'product.update', entity: 'Product', entityId: id, label: after.name, before, after });
    return after;
  });
  res.json(product);
});

productsRouter.get('/:id/prices', can('prices.view'), async (req, res) => {
  const scope = locationScope(res.locals.user);
  res.json(await db.productPrice.findMany({
    where: { productId: idParam(req), ...(scope ? { OR: [{ locationId: null }, { locationId: scope }] } : {}) },
    include: { location: { select: { name: true } } },
    orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }],
  }));
});

// Adds a price with a start date. Past prices stay, so old reports keep their numbers.
productsRouter.post('/:id/prices', can('prices.manage'), async (req, res) => {
  const productId = idParam(req);
  const { locationId, price, effectiveFrom: from } = body(setPriceSchema, req);
  const effectiveFrom = dateOnly(from);
  const row = await db.$transaction(async (tx) => {
    const product = await tx.product.findUnique({ where: { id: productId } });
    if (!product) throw notFound('Product');
    const branch = locationId ? await tx.location.findUnique({ where: { id: locationId } }) : null;
    if (locationId && branch?.type !== 'BRANCH') throw notFound('Branch');
    if (from < todayIso()) {
      // A past date may fill a gap for a product that had no price yet. It never changes a price that was in use.
      const earlier = await tx.productPrice.count({ where: { productId, locationId: null, effectiveFrom: { lte: effectiveFrom } } });
      if (locationId || earlier) {
        throw new HttpError(400, 'Please check the highlighted fields', { effectiveFrom: 'Choose today or a later date' });
      }
    }
    const same = await tx.productPrice.findFirst({ where: { productId, locationId, effectiveFrom } });
    const saved = same
      ? await tx.productPrice.update({ where: { id: same.id }, data: { price } })
      : await tx.productPrice.create({ data: { productId, locationId, price, effectiveFrom } });
    await audit(tx, { userId: res.locals.user.id, action: 'price.set', entity: 'Product', entityId: productId, label: product.name,
      after: { for: branch?.name ?? 'All branches', price: price ?? 'General price', from, ...(same ? { replaced: same.price ?? 'General price' } : {}) } });
    return saved;
  });
  res.status(201).json(row);
});

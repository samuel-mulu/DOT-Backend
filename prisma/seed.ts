// Creates the first admin and imports the product list from the Excel ledger.
// Safe to run again: it never overwrites what is already there.
import argon2 from 'argon2';
import { DEFAULT_PERMISSIONS, createUserSchema, type Role } from '../src/shared';
import { db } from '../src/lib/db';
import catalog from './catalog.json';

// Dates of the ledger sheets the prices came from.
const GENERAL_PRICE_DATE = new Date('2026-12-23');
const ONE_DOT_PRICE_DATE = new Date('2026-10-04');

async function seedAdmin() {
  if (await db.user.count({ where: { role: 'ADMIN' } })) return;
  const input = createUserSchema.safeParse({
    fullName: process.env.ADMIN_NAME || 'Admin',
    phone: process.env.ADMIN_PHONE ?? '',
    password: process.env.ADMIN_PASSWORD ?? '',
    role: 'ADMIN',
    locationId: null,
  });
  if (!input.success) throw new Error('Set ADMIN_PHONE (like 0911234567) and ADMIN_PASSWORD (8 or more characters) in .env');
  const { password, ...data } = input.data;
  await db.user.create({ data: { ...data, passwordHash: await argon2.hash(password), mustChangePassword: true } });
  console.log(`Admin created: ${data.phone}`);
}

async function seedPermissions() {
  if (await db.rolePermission.count()) return;
  await db.rolePermission.createMany({
    data: Object.entries(DEFAULT_PERMISSIONS).flatMap(([role, keys]) => keys.map((permission) => ({ role: role as Role, permission }))),
  });
}

async function seedBakery() {
  if ((await db.location.count()) || (await db.product.count())) return;
  await db.$transaction(async (tx) => {
    const methods = await tx.paymentMethod.createManyAndReturn({
      data: [
        { name: 'Cash', type: 'CASH', sortOrder: 1 },
        { name: 'Telebirr', type: 'MOBILE_BANKING', sortOrder: 2 },
        { name: 'CBE', type: 'MOBILE_BANKING', sortOrder: 3 },
      ],
    });
    await tx.wasteReason.createMany({
      data: ['Spoiled', 'Damaged', 'Expired', 'Other'].map((name, i) => ({ name, sortOrder: i + 1 })),
    });
    await tx.location.create({ data: { name: 'Production', type: 'PRODUCTION' } });
    const branches = new Map<string, string>();
    for (const name of ['Dashin', 'Dejena', 'One Dot']) {
      const branch = await tx.location.create({
        data: { name, type: 'BRANCH', paymentMethods: { create: methods.map((m) => ({ paymentMethodId: m.id })) } },
      });
      branches.set(name, branch.id);
    }
    const categories = new Map<string, string>();
    for (const name of new Set(catalog.map((p) => p.category))) {
      categories.set(name, (await tx.category.create({ data: { name, sortOrder: categories.size + 1 } })).id);
    }
    for (const [i, p] of catalog.entries()) {
      await tx.product.create({
        data: {
          name: p.name,
          unit: p.unit as 'PIECE' | 'KG',
          sortOrder: i + 1,
          isActive: p.isActive,
          categoryId: categories.get(p.category)!,
          prices: {
            create: [
              ...(p.price ? [{ price: p.price, effectiveFrom: GENERAL_PRICE_DATE }] : []),
              ...Object.entries(p.branchPrices).map(([branch, price]) => ({ price, locationId: branches.get(branch)!, effectiveFrom: ONE_DOT_PRICE_DATE })),
            ],
          },
          standards: { create: Object.entries(p.standards).map(([branch, quantity]) => ({ quantity, locationId: branches.get(branch)! })) },
        },
      });
    }
  }, { timeout: 60_000 });
  console.log(`Imported ${catalog.length} products, 3 branches and 1 production location`);
}

await seedAdmin();
await seedPermissions();
await seedBakery();
await db.$disconnect();

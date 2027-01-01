import { z } from 'zod';
import { PERMISSION_KEYS, ROLES } from './permissions';

const name = (max = 80) => z.string().trim().min(1, 'This is required').max(max);
const sortOrder = z.number().int().min(0).max(9999);

// Accepts 0911..., 911..., 251911... and +251911..., and stores 0911...
export const phone = z
  .string()
  .transform((v) => v.replace(/[\s()-]/g, '').replace(/^(?:\+?251|0)?(?=[79]\d{8}$)/, '0'))
  .pipe(z.string().regex(/^0[79]\d{8}$/, 'Enter a phone number like 0911234567'));

export const password = z.string().min(8, 'Use at least 8 characters').max(128);
// Money and quantities travel as text, so no decimals are lost.
export const money = z.string().trim().regex(/^\d{1,9}(\.\d{1,2})?$/, 'Enter an amount like 110 or 110.50');
export const quantity = z.string().trim().regex(/^\d{1,8}(\.\d{1,3})?$/, 'Enter a quantity like 40 or 2.5');
export const isoDate = z.iso.date('Choose a date');

export const loginSchema = z.object({ phone, password: z.string().min(1, 'Enter your password').max(128) });

export const changePasswordSchema = z
  .object({ currentPassword: z.string().min(1, 'Enter your current password').max(128), newPassword: password })
  .refine((v) => v.currentPassword !== v.newPassword, { path: ['newPassword'], message: 'Choose a different password' });

export const createUserSchema = z.object({
  fullName: name(),
  phone,
  role: z.enum(ROLES),
  locationId: z.uuid().nullable(),
  password,
});
export const updateUserSchema = z
  .object({ fullName: name(), phone, role: z.enum(ROLES), locationId: z.uuid().nullable(), isActive: z.boolean() })
  .partial();
export const resetPasswordSchema = z.object({ password });
export const rolePermissionsSchema = z.object({ permissions: z.array(z.enum(PERMISSION_KEYS)) });

// Where people check in. Every new location needs it.
const position = {
  address: z.string().trim().max(300).nullable(),
  latitude: z.number('Choose the place on the map').min(-90, 'Choose the place on the map').max(90, 'Choose the place on the map'),
  longitude: z.number('Choose the place on the map').min(-180, 'Choose the place on the map').max(180, 'Choose the place on the map'),
  radiusMeters: z.number('Enter 10 to 10000 meters').int('Enter 10 to 10000 meters').min(10, 'Enter 10 to 10000 meters').max(10_000, 'Enter 10 to 10000 meters'),
  maxAccuracyMeters: z.number('Enter 5 to 5000 meters').int('Enter 5 to 5000 meters').min(5, 'Enter 5 to 5000 meters').max(5000, 'Enter 5 to 5000 meters'),
};
export const createLocationSchema = z.object({
  name: name(),
  type: z.enum(['PRODUCTION', 'BRANCH']),
  paymentMethodIds: z.array(z.uuid()),
  ...position,
});
export const updateLocationSchema = z
  .object({ name: name(), isActive: z.boolean(), paymentMethodIds: z.array(z.uuid()), ...position })
  .partial()
  .refine((v) => (v.latitude === undefined) === (v.longitude === undefined), { path: ['latitude'], message: 'Choose the place on the map' });

export const categorySchema = z.object({ name: name(), sortOrder });

export const createProductSchema = z.object({
  name: name(120),
  nameEn: z.string().trim().max(120).nullable(),
  categoryId: z.uuid('Choose a category'),
  unit: z.enum(['PIECE', 'KG']),
  sortOrder,
});
export const updateProductSchema = createProductSchema.extend({ isActive: z.boolean() }).partial();

// price: null is allowed for a branch only. It means "use the general price again".
export const setPriceSchema = z
  .object({ locationId: z.uuid().nullable(), price: money.nullable(), effectiveFrom: isoDate })
  .refine((v) => v.price !== null || v.locationId !== null, { path: ['price'], message: 'Enter a price' });

export const standardsSchema = z.object({
  items: z.array(z.object({ productId: z.uuid(), quantity })).max(1000),
});

export const PAYMENT_TYPES = ['CASH', 'MOBILE_BANKING'] as const;
export const createPaymentMethodSchema = z.object({ name: name(), type: z.enum(PAYMENT_TYPES), sortOrder });
export const updatePaymentMethodSchema = createPaymentMethodSchema.extend({ isActive: z.boolean() }).partial();
export const createWasteReasonSchema = z.object({ name: name(), sortOrder });
export const updateWasteReasonSchema = createWasteReasonSchema.extend({ isActive: z.boolean() }).partial();

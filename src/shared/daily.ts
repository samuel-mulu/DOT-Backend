import { z } from 'zod';
import { isoDate, money, quantity } from './schemas';

const note = z.string().trim().max(300).nullable();
const positive = quantity.refine((v) => Number(v) > 0, 'Must be more than 0');
const unique = <K extends string>(key: K) => (items: Record<K, string>[]) => new Set(items.map((i) => i[key])).size === items.length;

export const createTransferSchema = z
  .object({
    id: z.uuid(), // made on the device, so sending twice saves once
    fromId: z.uuid(),
    toId: z.uuid('Choose where it goes'),
    paperRef: z.string().trim().max(40).nullable(),
    note,
    items: z
      .array(z.object({ productId: z.uuid(), quantity: positive }))
      .min(1, 'Enter at least one quantity')
      .max(500)
      .refine(unique('productId'), 'A product appears twice'),
  })
  .refine((v) => v.fromId !== v.toId, { path: ['toId'], message: 'Choose a different place' });

export const receiveTransferSchema = z.object({
  receivedDate: isoDate.optional(),
  items: z.array(z.object({ productId: z.uuid(), quantity })).max(500).refine(unique('productId'), 'A product appears twice'),
});

export const submitCloseSchema = z.object({
  locationId: z.uuid(),
  date: isoDate,
  note,
  lines: z
    .array(z.object({ productId: z.uuid(), closing: quantity, opening: quantity.optional() })) // opening: first day only
    .max(1000)
    .refine(unique('productId'), 'A product appears twice'),
  waste: z.array(z.object({ productId: z.uuid(), wasteReasonId: z.uuid(), quantity: positive, note })).max(300),
  payments: z
    .array(z.object({ paymentMethodId: z.uuid(), amount: money }))
    .max(50)
    .refine(unique('paymentMethodId'), 'A payment method appears twice'),
  expenses: z
    .array(z.object({ reason: z.string().trim().min(1, 'Write what it was for').max(120), amount: money.refine((v) => Number(v) > 0, 'Must be more than 0') }))
    .max(100),
});

export const reopenCloseSchema = z.object({ reason: z.string().trim().min(3, 'Write the reason').max(300) });

export const SALE_KINDS = ['BULK', 'SINGLE'] as const;
export const createSaleSchema = z
  .object({
    id: z.uuid(), // made on the device, so saving twice saves once
    locationId: z.uuid('Choose the location'),
    kind: z.enum(SALE_KINDS),
    customerName: z.string().trim().max(120).nullable(),
    customerPhone: z.string().trim().max(30).nullable(),
    paymentMethodId: z.uuid('Choose how it was paid'),
    note,
    items: z
      .array(z.object({ productId: z.uuid(), quantity: positive, unitPrice: money.refine((v) => Number(v) > 0, 'Must be more than 0') }))
      .min(1, 'Enter at least one quantity')
      .max(300)
      .refine(unique('productId'), 'A product appears twice'),
  })
  .refine((v) => v.kind === 'SINGLE' || !!v.customerName, { path: ['customerName'], message: 'Write who bought it' });

const cash = money.refine((v) => Number(v) > 0, 'Must be more than 0');
export const createHandoverSchema = z.object({
  id: z.uuid(),
  locationId: z.uuid('Choose the location'),
  receiverId: z.uuid('Choose who receives it'),
  amount: cash,
  note,
});
export const receiveHandoverSchema = z.object({ amount: money });

// The position of the phone at the moment of pressing the button.
export const positionSchema = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  accuracy: z.number().min(0).max(1_000_000),
  capturedAt: z.iso.datetime(),
});
// A shift that is open longer than this has no check-out.
export const MAX_SHIFT_HOURS = 18;

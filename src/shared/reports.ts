import { z } from 'zod';
import type { Permission } from './permissions';
import { isoDate } from './schemas';

// needs: who may open it. everywhere: cashier and production accounts that may open it see every location, not only their own.
type ReportInfo = { key: string; label: string; note: string; needs: Permission; everywhere?: true };
export const REPORTS = [
  { key: 'daily', label: 'Daily branch sheet', note: 'Every product of the day, like the Excel ledger.', needs: 'reports.view' },
  { key: 'money', label: 'Money summary', note: 'Expected money, counted money and the difference.', needs: 'reports.view' },
  { key: 'transfers', label: 'Transfer differences', note: 'What was sent and what really arrived.', needs: 'reports.view' },
  { key: 'sales', label: 'Product sales', note: 'What sells most, in each branch.', needs: 'reports.view' },
  { key: 'leftover', label: 'Leftover and waste', note: 'What is made too much.', needs: 'reports.view' },
  { key: 'receipts', label: 'Sales with a receipt', note: 'Every bulk and single sale, at the branches and at production.', needs: 'reports.view' },
  { key: 'handovers', label: 'Cash handed over', note: 'Who gave cash, who received it, and what was missing.', needs: 'money.receive', everywhere: true },
  { key: 'attendance', label: 'Attendance', note: 'When each person checked in and out, and for how long.', needs: 'attendance.view', everywhere: true },
] as const satisfies readonly ReportInfo[];
export const reportInfo = (key: string): ReportInfo | undefined => REPORTS.find((r) => r.key === key);
export type ReportKey = (typeof REPORTS)[number]['key'];

const ids = z.string().optional().transform((v) => (v ? v.split(',') : [])).pipe(z.array(z.uuid()).max(300));
export const reportQuerySchema = z
  .object({
    from: isoDate,
    to: isoDate,
    branches: ids,
    categories: ids,
    products: ids,
    status: z.enum(['all', 'SUBMITTED', 'VERIFIED']).default('all'),
    differences: z.stringbool().default(false),
  })
  .refine((v) => v.from <= v.to, { path: ['to'], message: 'The end date is before the start date' })
  .refine((v) => Date.parse(v.to) - Date.parse(v.from) <= 366 * 86_400_000, { path: ['to'], message: 'Choose one year or less' });
export type ReportQuery = z.output<typeof reportQuerySchema>;

// The screen, the PDF and the Excel file are all drawn from this one result, so their totals always agree.
export type Column = { key: string; label: string; type: 'text' | 'date' | 'time' | 'quantity' | 'money' | 'percent'; words?: true }; // words: the values are fixed words, so they are translated
export type Row = Record<string, string | number | null>;
export type Report = { title: string; filters: string[]; columns: Column[]; rows: Row[]; totals: Row; facts?: [name: string, value: string, word?: true][]; signatures?: string[] };

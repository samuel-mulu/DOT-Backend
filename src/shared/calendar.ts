import { toEC, toGC } from 'kenat';

// Kenat converts between the calendars. Everywhere else a date is plain ISO text (YYYY-MM-DD, Gregorian),
// and that is also what the database keeps. Only what people read or choose is Ethiopian.
export type EthDate = { year: number; month: number; day: number };
// Month names come from the word list (src/shared/words.ts), in the language of the reader.
export const ETH_MONTHS = ['Meskerem', 'Tikimt', 'Hidar', 'Tahsas', 'Tir', 'Yekatit', 'Megabit', 'Miazia', 'Ginbot', 'Sene', 'Hamle', 'Nehase', 'Pagume'] as const;

const DAY = 86_400_000;
const two = (n: number) => String(n).padStart(2, '0');

export const ethDaysInMonth = (year: number, month: number) => (month < 13 ? 30 : year % 4 === 3 ? 6 : 5);

export function ethToIso({ year, month, day }: EthDate): string {
  const g = toGC(year, month, day);
  return `${g.year}-${two(g.month)}-${two(g.day)}`;
}

export function isoToEth(iso: string): EthDate {
  const [year, month, day] = iso.slice(0, 10).split('-').map(Number) as [number, number, number];
  return toEC(year, month, day);
}

// 14/4/2019, as written in the ledger
export function formatEth(iso: string): string {
  const { year, month, day } = isoToEth(iso);
  return `${day}/${month}/${year}`;
}

export const addDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);

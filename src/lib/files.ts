import type { Request, Response } from 'express';
import { z } from 'zod';
import { formatEth, translate, translateMessage, type Lang, type Report, type Values } from '../shared';
import { WORDS } from '../shared/words';
import { todayIso } from './dates';
import { HttpError } from './http';
import { reportExcel } from './report-excel';
import { reportPdf } from './report-pdf';

export type FileInfo = { by: string; printed: string; lang: Lang; t: (key: string, values?: Values) => string };

const clock = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Addis_Ababa' });
export const timeOf = (value: string | Date) => clock.format(new Date(value));
export const langOf = (req: Request): Lang => z.enum(['en', 'am', 'ti']).catch('en').parse(req.query.lang);

export function fileInfo(req: Request, res: Response): FileInfo {
  const lang = langOf(req);
  return { by: res.locals.user.fullName, printed: `${formatEth(todayIso())} ${timeOf(new Date())}`, lang, t: (key, values) => translate(WORDS, lang, key, values) };
}

// Titles, column names and fixed words in the language of the reader. Names that people typed stay as they are.
export function inLanguage(report: Report, { lang, t }: FileInfo): Report {
  return {
    ...report,
    title: translateMessage(WORDS, lang, report.title),
    filters: report.filters.map((f) => translateMessage(WORDS, lang, f)),
    facts: report.facts?.map(([name, value, word]) => [t(name), word ? t(value) : value]),
    signatures: report.signatures?.map((s) => t(s)),
    columns: report.columns.map((c) => ({ ...c, label: t(c.label) })),
    rows: report.rows.map((row) => ({ ...row, ...Object.fromEntries(report.columns.filter((c) => c.words && row[c.key]).map((c) => [c.key, t(String(row[c.key]))])) })),
  };
}

export async function sendFile(req: Request, res: Response, report: Report, name: string) {
  const format = z.enum(['pdf', 'xlsx']).default('pdf').parse(req.query.format);
  if (format === 'pdf' && report.rows.length > 3000) throw new HttpError(400, 'This PDF would be too long. Choose fewer days, or download Excel.');
  const info = fileInfo(req, res);
  const translated = inLanguage(report, info);
  res.attachment(`dot-bakery-${name}.${format}`).send(format === 'pdf' ? await reportPdf(translated, info) : await reportExcel(translated, info));
}
// Files are named with the Ethiopian date: 14-4-2019
export const ethName = (iso: string) => formatEth(iso).replaceAll('/', '-');

import { Router } from 'express';
import { z } from 'zod';
import { addDays, reportInfo, reportQuerySchema, type ReportKey } from '../shared';
import { Prisma } from '../generated/prisma/client';
import { can, locationScope, type AuthUser } from '../lib/auth';
import { todayIso } from '../lib/dates';
import { db } from '../lib/db';
import { HttpError } from '../lib/http';
import { buildReport, ledgerDays } from '../lib/report-data';
import { ethName, fileInfo, sendFile } from '../lib/files';
import { ledgerExcel } from '../lib/report-excel';
import { openDays } from '../lib/stock';

export const reportsRouter = Router();

// What needs attention now. Each person sees only what their permissions and location allow.
reportsRouter.get('/today', async (_req, res) => {
  const user = res.locals.user;
  const may = (p: AuthUser['permissions'][number]) => user.permissions.includes(p);
  const scope = locationScope(user);
  const today = todayIso();
  const [toConfirm, waiting, toVerify, cashToConfirm, days] = await Promise.all([
    may('transfers.receive') ? db.transfer.count({ where: { status: 'SENT', ...(scope ? { toId: scope } : {}) } }) : 0,
    may('transfers.create') && scope ? db.transfer.count({ where: { status: 'SENT', fromId: scope } }) : 0,
    may('closes.verify') ? db.dailyClose.count({ where: { status: 'SUBMITTED', ...(scope ? { locationId: scope } : {}) } }) : 0,
    may('money.receive') ? db.handover.count({ where: { status: 'SENT', receiverId: user.id } }) : 0,
    may('closes.submit') || may('closes.verify') ? openDays(db, today) : [],
  ]);
  const branches = days.filter((b) => !scope || b.id === scope).map(({ last, ...b }) => ({ ...b, closedToday: !!last && last >= today }));
  res.json({ today, toConfirm, waiting, toVerify, cashToConfirm, branches });
});

reportsRouter.get('/dashboard', can('reports.view'), async (req, res) => {
  const q = reportQuerySchema.parse(req.query);
  const scope = locationScope(res.locals.user);
  const only = scope ? [scope] : q.branches;
  const inBranch = (column: Prisma.Sql) => (only.length ? Prisma.sql`AND ${column} IN (${Prisma.join(only)})` : Prisma.empty);
  // The database adds up each day. Production has no close, so its receipts are its sales.
  const rows = await db.$queryRaw<{ date: string; branch: string; sales: number; difference: number; waste: number; closed: boolean }[]>`
    SELECT d."businessDate"::text AS date, l."name" AS branch, x."amount"::float8 AS sales, x."waste"::float8 AS waste, TRUE AS closed,
      (COALESCE((SELECT SUM("amount") FROM "Payment" WHERE "dailyCloseId" = d."id"), 0)
        + COALESCE((SELECT SUM("amount") FROM "Expense" WHERE "dailyCloseId" = d."id"), 0) - x."amount")::float8 AS difference
    FROM "DailyClose" d JOIN "Location" l ON l."id" = d."locationId"
    CROSS JOIN LATERAL (SELECT COALESCE(SUM("amount"), 0) AS "amount", COALESCE(SUM("waste" * "unitPrice"), 0) AS "waste" FROM "DailyCloseLine" WHERE "dailyCloseId" = d."id") x
    WHERE d."businessDate" BETWEEN ${q.from}::date AND ${q.to}::date AND d."status" <> 'OPEN' ${inBranch(Prisma.sql`d."locationId"`)}
    UNION ALL
    SELECT s."businessDate"::text, l."name", SUM(s."total")::float8, 0, FALSE, 0
    FROM "Sale" s JOIN "Location" l ON l."id" = s."locationId" AND l."type" = 'PRODUCTION'
    WHERE s."businessDate" BETWEEN ${q.from}::date AND ${q.to}::date AND s."cancelledAt" IS NULL ${inBranch(Prisma.sql`s."locationId"`)}
    GROUP BY s."businessDate", l."name"`;
  const add = (list: typeof rows) => ({
    sales: list.reduce((t, r) => t + r.sales, 0), difference: list.reduce((t, r) => t + r.difference, 0), waste: list.reduce((t, r) => t + r.waste, 0), days: list.filter((r) => r.closed).length,
  });
  const byDay = Map.groupBy(rows, (r) => r.date);
  const days = [];
  for (let d = q.from; d <= q.to; d = addDays(d, 1)) days.push({ date: d, sales: add(byDay.get(d) ?? []).sales });
  res.json({
    total: add(rows),
    days,
    branches: [...Map.groupBy(rows, (r) => r.branch)].map(([name, list]) => ({ name, ...add(list) })).sort((a, b) => b.sales - a.sales),
  });
});

reportsRouter.get('/:key', async (req, res) => {
  const report = reportInfo(req.params.key);
  if (!report) throw new HttpError(404, 'Report was not found');
  const user = res.locals.user;
  if (!user.permissions.includes(report.needs)) throw new HttpError(403, 'You do not have permission for this');
  const key = report.key as ReportKey;
  const format = z.enum(['json', 'pdf', 'xlsx']).default('json').parse(req.query.format);
  const q = reportQuerySchema.parse(req.query);
  const scope = report.everywhere ? null : locationScope(user);
  if (scope) q.branches = [scope];

  const name = `${key}-${ethName(q.from)}${q.to === q.from ? '' : `-to-${ethName(q.to)}`}`;
  if (format === 'xlsx' && key === 'daily') {
    const days = await ledgerDays(q);
    const kept = q.differences ? days.map((d) => ({ ...d, lines: d.lines.filter((l) => !l.received.equals(l.standard)) })) : days;
    return void res.attachment(`dot-bakery-${name}.xlsx`).send(await ledgerExcel(kept, fileInfo(req, res)));
  }
  const built = await buildReport(key, q);
  if (format === 'json') return void res.json(built);
  await sendFile(req, res, built, name);
});

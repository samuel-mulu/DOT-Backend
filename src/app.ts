import cookieParser from 'cookie-parser';
import express from 'express';
import helmet from 'helmet';
import { env } from './env';
import { requireAuth, requireNewPasswordDone } from './lib/auth';
import { HttpError, errorHandler } from './lib/http';
import { attendanceRouter } from './modules/attendance';
import { authRouter } from './modules/auth';
import { closesRouter } from './modules/closes';
import { moneyRouter } from './modules/money';
import { productsRouter } from './modules/products';
import { reportsRouter } from './modules/reports';
import { salesRouter } from './modules/sales';
import { settingsRouter } from './modules/settings';
import { systemRouter } from './modules/system';
import { transfersRouter } from './modules/transfers';
import { usersRouter } from './modules/users';

export const app = express();
// Only the nearest proxy is believed: Render in front of the API, or Next.js on the same machine. Everything before it can be made up by the sender.
app.set('trust proxy', env.RENDER ? 1 : 'loopback');
app.disable('x-powered-by');
app.use(helmet());
app.use(express.json({ limit: '500kb' }));
app.use(cookieParser());

// Stops other websites from sending changes with the user's cookies.
app.use((req, _res, next) => {
  const origin = req.get('origin');
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && origin && origin !== env.WEB_ORIGIN) {
    throw new HttpError(403, 'This request came from another website');
  }
  next();
});
app.use('/api', (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

app.get('/api/health', (_req, res) => void res.json({ ok: true }));
app.use('/api/auth', authRouter);
app.use('/api', requireAuth, requireNewPasswordDone);
app.use('/api/users', usersRouter);
app.use('/api/products', productsRouter);
app.use('/api/transfers', transfersRouter);
app.use('/api/closes', closesRouter);
app.use('/api/sales', salesRouter);
app.use('/api/money', moneyRouter);
app.use('/api/attendance', attendanceRouter);
app.use('/api/reports', reportsRouter);
app.use('/api', settingsRouter, systemRouter);
app.use((_req, _res, next) => next(new HttpError(404, 'Not found')));
app.use(errorHandler);

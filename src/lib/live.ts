import type { Server as HttpServer } from 'node:http';
import { Server } from 'socket.io';
import { env } from '../env';
import { authenticate, locationScope } from './auth';

// Live messages only say "something changed". The browser then reloads from the API,
// so a lost message never means wrong data, and no private data travels here.
export type LiveEvent = 'transfer.sent' | 'transfer.received' | 'transfer.changed' | 'close.submitted' | 'close.changed' | 'sale.changed' | 'money.sent' | 'money.changed' | 'attendance.changed';
let io: Server | null = null;

export function startLive(server: HttpServer) {
  io = new Server(server, {
    path: '/api/live',
    addTrailingSlash: false,
    serveClient: false,
    allowRequest: (req, done) => done(null, !req.headers.origin || req.headers.origin === env.WEB_ORIGIN),
  });
  io.use(async (socket, next) => {
    try {
      const token = /(?:^|;\s*)dot_access=([^;]+)/.exec(socket.handshake.headers.cookie ?? '')?.[1];
      const user = await authenticate(token);
      await socket.join([
        locationScope(user) ?? 'all',
        ...(user.permissions.includes('money.receive') ? ['see:money'] : []),
        ...(user.permissions.includes('attendance.view') ? ['see:attendance'] : []),
      ]);
      next();
    } catch {
      next(new Error('signed-out'));
    }
  });
}

// Call this after the transaction has finished.
export const announceTo = (event: LiveEvent, rooms: string[], ...ids: string[]) => void io?.to(rooms).emit('changed', event, ids);
export const announce = (event: LiveEvent, ...locationIds: string[]) => announceTo(event, ['all', ...locationIds], ...locationIds);

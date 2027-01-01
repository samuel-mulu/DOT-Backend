import { app } from './app';
import { env } from './env';
import { db } from './lib/db';
import { startLive } from './lib/live';

const server = app.listen(env.API_PORT, '127.0.0.1', (error) => {
  if (error) throw error;
  console.log(`API ready on http://localhost:${env.API_PORT}`);
});

startLive(server);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    server.close(() => void db.$disconnect().then(() => process.exit(0)));
    server.closeAllConnections();
  });
}

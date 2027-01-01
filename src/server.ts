import { app } from './app';
import { env } from './env';
import { db } from './lib/db';
import { startLive } from './lib/live';

// On Render the API is reached from outside. Everywhere else only from the same machine.
const port = env.RENDER ? (env.PORT ?? 10_000) : env.API_PORT;
const server = app.listen(port, env.RENDER ? '0.0.0.0' : '127.0.0.1', (error) => {
  if (error) throw error;
  console.log(`API ready on http://localhost:${port}`);
});

startLive(server);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    server.close(() => void db.$disconnect().then(() => process.exit(0)));
    server.closeAllConnections();
  });
}

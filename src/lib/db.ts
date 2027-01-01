import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type Prisma } from '../generated/prisma/client';
import { env } from '../env';

// Opening a connection to a database in another country takes several round trips, so connections stay open between requests.
const pool = { max: 10, idleTimeoutMillis: 4 * 60_000, keepAlive: true };
export const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: env.DATABASE_URL, ...pool }) });
export type Tx = Prisma.TransactionClient;

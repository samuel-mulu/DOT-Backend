import './src/load-env';
import { defineConfig } from 'prisma/config';

// Neon: migrations need the direct connection, not the pooled one that the app uses.
const url = (process.env.DATABASE_URL ?? '').replace(/-pooler(?=\.[^/]*neon\.tech)/, '');

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations', seed: 'tsx prisma/seed.ts' },
  datasource: { url },
});

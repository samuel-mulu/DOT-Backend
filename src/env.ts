import './load-env';
import { z } from 'zod';

const parsed = z
  .object({
    DATABASE_URL: z.string().min(1),
    JWT_SECRET: z.string().min(32, 'must be at least 32 characters'),
    API_PORT: z.coerce.number().int().default(4000),
    WEB_ORIGIN: z.url().default('http://localhost:3000'),
  })
  .safeParse(process.env);

if (!parsed.success) {
  console.error('Check your .env file:\n' + z.prettifyError(parsed.error));
  process.exit(1);
}

export const env = parsed.data;

import './load-env';
import { z } from 'zod';

const parsed = z
  .object({
    DATABASE_URL: z.string().min(1),
    JWT_SECRET: z.string().min(32, 'must be at least 32 characters'),
    API_PORT: z.coerce.number().int().default(4000),
    // A browser sends its origin without a path or a last slash
    WEB_ORIGIN: z.url().default('http://localhost:3000').transform((v) => new URL(v).origin),
    // Render sets these two by itself
    RENDER: z.stringbool().default(false),
    PORT: z.coerce.number().int().optional(),
  })
  .refine((v) => !v.RENDER || v.WEB_ORIGIN.startsWith('https://'), { path: ['WEB_ORIGIN'], message: 'must be the https address of the website' })
  .safeParse(process.env);

if (!parsed.success) {
  console.error('Check your .env file:\n' + z.prettifyError(parsed.error));
  process.exit(1);
}

export const env = parsed.data;

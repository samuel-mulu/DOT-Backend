import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// One .env file in the backend folder serves the API, Prisma and the seed.
const file = fileURLToPath(new URL('../.env', import.meta.url));
if (existsSync(file)) process.loadEnvFile(file);

// Points everything that is loaded after this file at the demo database, and never at the real one.
import '../src/load-env';

const url = process.env.DEMO_DATABASE_URL ?? '';
if (!URL.canParse(url) || !new URL(url).pathname.endsWith('_demo')) {
  throw new Error('Set DEMO_DATABASE_URL in .env to a database whose name ends in "_demo"');
}
process.env.DATABASE_URL = url;
if ((process.env.DEMO_PASSWORD ?? '').length < 8) throw new Error('Set DEMO_PASSWORD (8 or more characters) in .env. All demo users share it');

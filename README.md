# Dot Bakery

Production and branch control for Dot Bakery. Version 1. Every screen uses the real API and PostgreSQL. There is no mock data.

- **Transfers:** deliveries, returns and moves between branches, confirmed by the receiver, with live updates
- **Close day:** leftovers, waste, money and expenses; the system calculates sold and the difference
- **Sales:** receipts for bulk orders and single sales, at a branch or at production. Everything else is still counted when the day is closed
- **Closed days:** a manager verifies or reopens
- **Cash:** the cashier gives cash to the manager or to production. The receiver counts and confirms it. The page shows what should still be at each location
- **Attendance:** cashiers and production check in and out with their phone, only inside the circle around their location
- **Reports:** eight reports with filters. Reports and receipts can be printed or saved as PDF and Excel
- **Languages:** English, Amharic and Tigrinya, also in the files
- **Calendar:** screens and files show Ethiopian dates. The API and the database keep Gregorian dates
- **Setup:** users, roles and permissions, products and prices, standard quantities, branches, payment methods, waste reasons
- **System:** signed-in devices and an activity log

## Start it on your computer

You need Node.js 22 or newer, and Docker (or your own PostgreSQL 15 or newer).

1. In `backend`, copy `.env.example` to `.env`. Fill in `JWT_SECRET`, `ADMIN_PHONE` and `ADMIN_PASSWORD`.
2. In `backend`, run:

```
docker compose up -d
npm install
npm run db:generate
npm run db:deploy
npm run db:seed
npm run dev
```

3. In a second terminal, in `frontend`, run:

```
npm install
npm run dev
```

4. Open http://localhost:3000 and sign in with the admin phone and password. You will choose a new password first.

`db:seed` creates the first admin and imports the ledger products. It is safe to run again: it never overwrites existing data. After the first sign-in, remove `ADMIN_PASSWORD` from `.env`.

## Demo data

Real days from the Excel ledger (9, 13 and 14/4/2019, and the cookie receipts), in a separate database. It never touches your real data: it stops unless the database name ends in `_demo`.

1. Put the Excel in `backend/data/ledger.xlsx`. Fill in `DEMO_DATABASE_URL` and `DEMO_PASSWORD` in `backend/.env`.
2. Apply the migration by running `db:deploy` with `DATABASE_URL` pointing to the demo database.
3. In `backend`, run `npm run db:seed:demo`. It is safe to run again.
4. To look at it, stop the normal API and run `npm run start:demo` in `backend`. Start the frontend as usual.

Demo users, all with `DEMO_PASSWORD` (the phone numbers are not real):

| Phone | User |
| --- | --- |
| 0900000001 | Production |
| 0900000002 | Cashier, Dashin |
| 0900000003 | Cashier, Dejena |
| 0900000004 | Cashier, One Dot |
| 0900000005 | Manager |

## Folders

| Folder | What is inside |
| --- | --- |
| `frontend` | Next.js screens. `frontend/src/app/(app)` has one folder per page |
| `backend` | Express API and Socket.IO. `backend/src/modules` has one file per area, `backend/src/lib/stock.ts` has the stock rules |
| `backend/prisma` | Database schema, migration, seed and imported product list |
| `backend/src/shared` and `frontend/src/shared` | Validation rules and the permission list. **The two copies must stay identical** |

## How the numbers work

- Sold = opening + received + moved in - moved out - waste - left
- Expected money = sold x the price on that day. Counted = payments + expenses. Difference = counted - expected
- A transfer leaves the sender when it is sent, and reaches the receiver when it is confirmed, with the quantity the receiver counted
- When today is already closed, new movements count for tomorrow
- Days close in order. Only the newest closed day can be reopened, because the next day starts from its leftovers
- Products sold with a receipt keep the price of that receipt: money of a product = (sold - sold with a receipt) x the price of the day + the money of its receipts. The cashier includes that money in the count
- Cash that should be at a location = cash counted in closed days (production: cash sales) + cash it received - cash it gave. It starts on the day the migration is applied. When less arrives than was given, the missing part stays with the giver
- A check-in is accepted when the phone is inside the circle and its position is exact enough. A shift open for more than 18 hours counts as "No check-out"
- The person who closes a day cannot verify it. A day with a missing price cannot be verified

## Updating an older version

Back up the database. In `backend`, run `npm install`, `npm run db:generate` and `npm run db:deploy`. In `frontend`, run `npm install`. Restart both. Your data stays.

Then open Branches and set every location on the map. Nobody can check in at a location before that.

## Rules to keep

- Check permissions in the API with `can('...')`. Hiding a button is not security.
- Write changes and their activity log entry in one transaction, with `audit(tx, ...)`.
- When you change a file in `src/shared`, copy it to the other folder too.
- Add new permissions in `src/shared/permissions.ts`, in both folders. They appear on the Permissions page by themselves.
- Never overwrite a price or delete a product. Add a new price, or switch the product off.
- Change stock only inside a transaction that calls `lockLocations` first.
- After changing `schema.prisma`, run `npm run db:migrate` in `backend`. It also proposes to drop the index `ProductPrice_one_per_day`, which Prisma cannot describe. Delete that line from the new migration.
- Write every text in English inside `t('...')` and add its Amharic and Tigrinya to `src/shared/words.ts`. `npm run check:words` in `frontend` lists what is missing.

## Tests

Create an empty database whose name ends in `_test`. **The tests erase it.** Apply the migration to it by running `db:deploy` with `DATABASE_URL` pointing there, then, in `backend`, run `npm test` with `TEST_DATABASE_URL` set to it.

## Going live on Render and Vercel

The browser talks only to Vercel. Vercel forwards `/api` to Render, so logins stay safe and no CORS is needed.

1. **Render (this repository):** New > Blueprint, choose the repository. `render.yaml` has the settings. Render asks for `DATABASE_URL` (the Neon address) and `WEB_ORIGIN` (the https address of the website on Vercel; correct it after step 2 if it is different). Every deploy applies new migrations to that database.
2. **Vercel (the frontend repository):** import it as a Next.js project and add the environment variable `API_URL` with the address of the API, like `https://dot-bakery-api.onrender.com`. After changing it, deploy again: it is read during the build.
3. Open `https://<your website>/api/health`. It must show `{"ok":true}`.
4. For a new database, run `npm run db:seed` once on your computer with `DATABASE_URL` and the `ADMIN_...` values in `.env`.

- `WEB_ORIGIN` must be exactly the address people open. Saving is refused on other addresses, such as the preview addresses of Vercel.
- The free plan of Render sleeps after 15 quiet minutes. The next person then waits about a minute.

## Going live on your own server

- Serve the site over HTTPS and set `WEB_ORIGIN` to that address. Login cookies then become secure-only. Phones give their position only over HTTPS, so check-in does not work without it (except on localhost).
- In `backend`, run `npm start`. In `frontend`, run `npm run build`, then `npm start`. The API listens only on the same machine; Next.js forwards `/api` and the live connection to it. If you put Nginx in front, allow WebSocket upgrades.
- Run one API process. That is enough for a bakery, and live updates need it.
- Change the database password, and back up the database every day.

`npm audit` reports warnings in packages used by the Prisma 7 command-line tool (`effect`, `mysql2`). This app uses PostgreSQL and does not call them. Do not run `npm audit fix --force`, because it installs Prisma 8.

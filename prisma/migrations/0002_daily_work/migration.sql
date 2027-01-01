-- AlterEnum
BEGIN;
CREATE TYPE "TransferStatus_new" AS ENUM ('SENT', 'RECEIVED', 'CANCELLED');
ALTER TABLE "Transfer" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "Transfer" ALTER COLUMN "status" TYPE "TransferStatus_new" USING ("status"::text::"TransferStatus_new");
ALTER TYPE "TransferStatus" RENAME TO "TransferStatus_old";
ALTER TYPE "TransferStatus_new" RENAME TO "TransferStatus";
DROP TYPE "TransferStatus_old";
ALTER TABLE "Transfer" ALTER COLUMN "status" SET DEFAULT 'SENT';
COMMIT;

-- DropIndex
DROP INDEX "Transfer_toId_businessDate_idx";

-- AlterTable
ALTER TABLE "Transfer" ADD COLUMN     "receivedDate" DATE,
ALTER COLUMN "status" SET DEFAULT 'SENT';

-- CreateIndex
CREATE INDEX "Transfer_toId_receivedDate_idx" ON "Transfer"("toId", "receivedDate");

-- Production confirms returns, so it needs this permission too (only where the roles were already set up)
INSERT INTO "RolePermission" ("role", "permission")
SELECT 'PRODUCTION', 'transfers.receive' WHERE EXISTS (SELECT 1 FROM "RolePermission" WHERE "role" = 'PRODUCTION')
ON CONFLICT DO NOTHING;

-- AlterTable
ALTER TABLE "DailyCloseLine" ADD COLUMN "standard" DECIMAL(12,3) NOT NULL DEFAULT 0;

-- CreateEnum
CREATE TYPE "SaleKind" AS ENUM ('BULK', 'SINGLE');

-- CreateEnum
CREATE TYPE "HandoverStatus" AS ENUM ('SENT', 'RECEIVED', 'CANCELLED');

-- AlterTable
ALTER TABLE "DailyCloseLine" ADD COLUMN     "saleAmount" DECIMAL(14,2) NOT NULL DEFAULT 0,
ADD COLUMN     "saleQuantity" DECIMAL(12,3) NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "Location" ADD COLUMN     "address" TEXT,
ADD COLUMN     "cashFrom" DATE NOT NULL DEFAULT CURRENT_DATE,
ADD COLUMN     "latitude" DECIMAL(10,7),
ADD COLUMN     "longitude" DECIMAL(10,7),
ADD COLUMN     "maxAccuracyMeters" INTEGER NOT NULL DEFAULT 100,
ADD COLUMN     "radiusMeters" INTEGER NOT NULL DEFAULT 150;

-- CreateTable
CREATE TABLE "Sale" (
    "id" TEXT NOT NULL,
    "receiptNo" SERIAL NOT NULL,
    "kind" "SaleKind" NOT NULL,
    "locationId" TEXT NOT NULL,
    "businessDate" DATE NOT NULL,
    "customerName" TEXT,
    "customerPhone" TEXT,
    "paymentMethodId" TEXT NOT NULL,
    "total" DECIMAL(14,2) NOT NULL,
    "note" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelledAt" TIMESTAMP(3),

    CONSTRAINT "Sale_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SaleItem" (
    "saleId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "quantity" DECIMAL(12,3) NOT NULL,
    "unitPrice" DECIMAL(12,2) NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,

    CONSTRAINT "SaleItem_pkey" PRIMARY KEY ("saleId","productId")
);

-- CreateTable
CREATE TABLE "Handover" (
    "id" TEXT NOT NULL,
    "receiptNo" SERIAL NOT NULL,
    "locationId" TEXT NOT NULL,
    "businessDate" DATE NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "receivedAmount" DECIMAL(14,2),
    "status" "HandoverStatus" NOT NULL DEFAULT 'SENT',
    "note" TEXT,
    "givenById" TEXT NOT NULL,
    "receiverId" TEXT NOT NULL,
    "toLocationId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "receivedAt" TIMESTAMP(3),

    CONSTRAINT "Handover_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Attendance" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "workDate" DATE NOT NULL,
    "checkInAt" TIMESTAMP(3) NOT NULL,
    "checkInDistance" INTEGER NOT NULL,
    "checkInAccuracy" INTEGER NOT NULL,
    "checkOutAt" TIMESTAMP(3),
    "checkOutDistance" INTEGER,
    "checkOutAccuracy" INTEGER,
    "missedCheckOut" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "Attendance_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Sale_receiptNo_key" ON "Sale"("receiptNo");

-- CreateIndex
CREATE INDEX "Sale_locationId_businessDate_idx" ON "Sale"("locationId", "businessDate");

-- CreateIndex
CREATE INDEX "Sale_businessDate_idx" ON "Sale"("businessDate");

-- CreateIndex
CREATE INDEX "SaleItem_productId_idx" ON "SaleItem"("productId");

-- CreateIndex
CREATE UNIQUE INDEX "Handover_receiptNo_key" ON "Handover"("receiptNo");

-- CreateIndex
CREATE INDEX "Handover_locationId_businessDate_idx" ON "Handover"("locationId", "businessDate");

-- CreateIndex
CREATE INDEX "Handover_receiverId_status_idx" ON "Handover"("receiverId", "status");

-- CreateIndex
CREATE INDEX "Handover_businessDate_idx" ON "Handover"("businessDate");

-- CreateIndex
CREATE INDEX "Attendance_userId_checkInAt_idx" ON "Attendance"("userId", "checkInAt");

-- CreateIndex
CREATE INDEX "Attendance_workDate_idx" ON "Attendance"("workDate");

-- CreateIndex
CREATE INDEX "Attendance_locationId_workDate_idx" ON "Attendance"("locationId", "workDate");

-- AddForeignKey
ALTER TABLE "Sale" ADD CONSTRAINT "Sale_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Sale" ADD CONSTRAINT "Sale_paymentMethodId_fkey" FOREIGN KEY ("paymentMethodId") REFERENCES "PaymentMethod"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Sale" ADD CONSTRAINT "Sale_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SaleItem" ADD CONSTRAINT "SaleItem_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "Sale"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SaleItem" ADD CONSTRAINT "SaleItem_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Handover" ADD CONSTRAINT "Handover_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Handover" ADD CONSTRAINT "Handover_toLocationId_fkey" FOREIGN KEY ("toLocationId") REFERENCES "Location"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Handover" ADD CONSTRAINT "Handover_givenById_fkey" FOREIGN KEY ("givenById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Handover" ADD CONSTRAINT "Handover_receiverId_fkey" FOREIGN KEY ("receiverId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Attendance" ADD CONSTRAINT "Attendance_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Attendance" ADD CONSTRAINT "Attendance_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- The new permissions, only where the roles were already set up
INSERT INTO "RolePermission" ("role", "permission")
SELECT v."role"::"Role", v."permission" FROM (VALUES
  ('MANAGER', 'sales.price'), ('MANAGER', 'money.receive'), ('MANAGER', 'attendance.view'),
  ('PRODUCTION', 'sales.create'), ('PRODUCTION', 'sales.price'), ('PRODUCTION', 'money.give'), ('PRODUCTION', 'money.receive'), ('PRODUCTION', 'attendance.view'),
  ('CASHIER', 'sales.create'), ('CASHIER', 'money.give')
) AS v("role", "permission")
WHERE EXISTS (SELECT 1 FROM "RolePermission" r WHERE r."role" = v."role"::"Role")
ON CONFLICT DO NOTHING;

-- Extra safety rules that the Prisma schema cannot describe
ALTER TABLE "Location" ADD CONSTRAINT "Location_position_check" CHECK (("latitude" IS NULL) = ("longitude" IS NULL) AND "radiusMeters" > 0 AND "maxAccuracyMeters" > 0);
ALTER TABLE "SaleItem" ADD CONSTRAINT "SaleItem_values_check" CHECK ("quantity" > 0 AND "unitPrice" >= 0 AND "amount" >= 0);
ALTER TABLE "Handover" ADD CONSTRAINT "Handover_amount_check" CHECK ("amount" > 0 AND "receivedAmount" >= 0);
ALTER TABLE "Attendance" ADD CONSTRAINT "Attendance_order_check" CHECK ("checkOutAt" >= "checkInAt");

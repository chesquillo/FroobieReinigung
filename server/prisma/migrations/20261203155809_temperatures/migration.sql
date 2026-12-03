-- AlterTable
ALTER TABLE "Machine" ADD COLUMN "sensorName" TEXT;
ALTER TABLE "Machine" ADD COLUMN "tempMax" REAL;
ALTER TABLE "Machine" ADD COLUMN "tempMin" REAL;

-- CreateTable
CREATE TABLE "TemperatureReading" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "machineId" INTEGER NOT NULL,
    "measuredAt" DATETIME NOT NULL,
    "value" REAL NOT NULL,
    "importId" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TemperatureReading_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES "Machine" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "TemperatureImport" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "machineId" INTEGER NOT NULL,
    "userId" INTEGER,
    "source" TEXT NOT NULL DEFAULT 'CSV',
    "fileName" TEXT,
    "fromAt" DATETIME,
    "toAt" DATETIME,
    "added" INTEGER NOT NULL DEFAULT 0,
    "skipped" INTEGER NOT NULL DEFAULT 0,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TemperatureImport_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES "Machine" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "TemperatureReading_machineId_measuredAt_idx" ON "TemperatureReading"("machineId", "measuredAt");

-- CreateIndex
CREATE UNIQUE INDEX "TemperatureReading_machineId_measuredAt_key" ON "TemperatureReading"("machineId", "measuredAt");

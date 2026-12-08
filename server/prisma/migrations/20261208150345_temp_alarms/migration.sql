-- CreateTable
CREATE TABLE "TemperatureAlarm" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "machineId" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "startedAt" DATETIME NOT NULL,
    "lastOutAt" DATETIME,
    "endedAt" DATETIME,
    "peakValue" REAL,
    "limitValue" REAL,
    "acknowledgedAt" DATETIME,
    "acknowledgedById" INTEGER,
    "correctiveAction" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TemperatureAlarm_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES "Machine" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "TemperatureAlarm_acknowledgedById_fkey" FOREIGN KEY ("acknowledgedById") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Machine" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "number" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "model" TEXT,
    "serialNumber" TEXT,
    "manufacturer" TEXT,
    "location" TEXT,
    "photoUrl" TEXT,
    "qrToken" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OK',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "archivedAt" DATETIME,
    "archivedReason" TEXT,
    "tempMonitoring" BOOLEAN NOT NULL DEFAULT false,
    "tempMin" REAL,
    "tempMax" REAL,
    "sensorName" TEXT,
    "alarmDelayMin" INTEGER NOT NULL DEFAULT 15,
    "noDataMin" INTEGER NOT NULL DEFAULT 60
);
INSERT INTO "new_Machine" ("archivedAt", "archivedReason", "createdAt", "id", "location", "manufacturer", "model", "name", "number", "photoUrl", "qrToken", "sensorName", "serialNumber", "status", "tempMax", "tempMin", "tempMonitoring") SELECT "archivedAt", "archivedReason", "createdAt", "id", "location", "manufacturer", "model", "name", "number", "photoUrl", "qrToken", "sensorName", "serialNumber", "status", "tempMax", "tempMin", "tempMonitoring" FROM "Machine";
DROP TABLE "Machine";
ALTER TABLE "new_Machine" RENAME TO "Machine";
CREATE UNIQUE INDEX "Machine_number_key" ON "Machine"("number");
CREATE UNIQUE INDEX "Machine_qrToken_key" ON "Machine"("qrToken");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE INDEX "TemperatureAlarm_acknowledgedAt_idx" ON "TemperatureAlarm"("acknowledgedAt");

-- CreateIndex
CREATE UNIQUE INDEX "TemperatureAlarm_machineId_kind_startedAt_key" ON "TemperatureAlarm"("machineId", "kind", "startedAt");

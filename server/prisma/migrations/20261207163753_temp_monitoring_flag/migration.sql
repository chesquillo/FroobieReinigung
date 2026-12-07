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
    "tempMonitoring" BOOLEAN NOT NULL DEFAULT false,
    "tempMin" REAL,
    "tempMax" REAL,
    "sensorName" TEXT
);
INSERT INTO "new_Machine" ("createdAt", "id", "location", "manufacturer", "model", "name", "number", "photoUrl", "qrToken", "sensorName", "serialNumber", "status", "tempMax", "tempMin") SELECT "createdAt", "id", "location", "manufacturer", "model", "name", "number", "photoUrl", "qrToken", "sensorName", "serialNumber", "status", "tempMax", "tempMin" FROM "Machine";
DROP TABLE "Machine";
ALTER TABLE "new_Machine" RENAME TO "Machine";
CREATE UNIQUE INDEX "Machine_number_key" ON "Machine"("number");
CREATE UNIQUE INDEX "Machine_qrToken_key" ON "Machine"("qrToken");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

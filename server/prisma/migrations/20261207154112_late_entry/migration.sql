-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_CleaningRecord" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "machineId" INTEGER NOT NULL,
    "planId" INTEGER,
    "userId" INTEGER NOT NULL,
    "date" TEXT NOT NULL,
    "startedAt" DATETIME,
    "completedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "wasStrict" BOOLEAN NOT NULL DEFAULT false,
    "signature" TEXT NOT NULL,
    "comment" TEXT,
    "status" TEXT NOT NULL DEFAULT 'OK',
    "lateEntry" BOOLEAN NOT NULL DEFAULT false,
    "lateReason" TEXT,
    CONSTRAINT "CleaningRecord_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES "Machine" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "CleaningRecord_planId_fkey" FOREIGN KEY ("planId") REFERENCES "CleaningPlan" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "CleaningRecord_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_CleaningRecord" ("comment", "completedAt", "date", "id", "machineId", "planId", "signature", "startedAt", "status", "userId", "wasStrict") SELECT "comment", "completedAt", "date", "id", "machineId", "planId", "signature", "startedAt", "status", "userId", "wasStrict" FROM "CleaningRecord";
DROP TABLE "CleaningRecord";
ALTER TABLE "new_CleaningRecord" RENAME TO "CleaningRecord";
CREATE INDEX "CleaningRecord_machineId_date_idx" ON "CleaningRecord"("machineId", "date");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

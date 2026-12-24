-- One row per finished live claim. Shadow runs and replays have no claim and cannot write here.
CREATE TABLE "RecipeAttemptCost" (
    "attemptPinId" TEXT NOT NULL,
    "finishedAt" TIMESTAMP(3) NOT NULL,
    "outcome" TEXT NOT NULL,
    "reason" TEXT,
    "requests" INTEGER NOT NULL CHECK ("requests" >= 0),
    "responseBytes" INTEGER NOT NULL CHECK ("responseBytes" >= 0),

    CONSTRAINT "RecipeAttemptCost_pkey" PRIMARY KEY ("attemptPinId"),
    CONSTRAINT "RecipeAttemptCost_attemptPinId_fkey" FOREIGN KEY ("attemptPinId")
        REFERENCES "RecipeAttemptPin"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "RecipeAttemptCost_finishedAt_idx" ON "RecipeAttemptCost"("finishedAt");

-- The programs that read the days of the acts from the pages of a source.
CREATE TABLE "LineupDayRecipe" (
    "sourceId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "program" TEXT,
    "verification" TEXT,
    "reason" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "checkedAt" TIMESTAMP(3),
    "captureId" TEXT,
    "outcome" TEXT,
    "detail" JSONB,

    CONSTRAINT "LineupDayRecipe_pkey" PRIMARY KEY ("sourceId", "revision"),
    CONSTRAINT "LineupDayRecipe_code_check" CHECK (("program" IS NULL) = ("verification" IS NULL)),
    CONSTRAINT "LineupDayRecipe_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "FestivalSource"("id")
        ON DELETE CASCADE ON UPDATE CASCADE
);

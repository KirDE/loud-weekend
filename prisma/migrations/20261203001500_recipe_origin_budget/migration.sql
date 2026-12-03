CREATE TABLE "ImporterRecipeOriginBudget" (
    "origin" TEXT PRIMARY KEY,
    "owner" TEXT,
    "expiresAt" TIMESTAMPTZ(3),
    "retryAtMs" BIGINT NOT NULL DEFAULT 0,
    CHECK (("owner" IS NULL) = ("expiresAt" IS NULL)),
    CHECK ("retryAtMs" BETWEEN 0 AND 9007199254740991)
);

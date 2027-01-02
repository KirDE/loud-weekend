-- Prisma 8 takes over the migrations only from a database that matches its contract exactly (#1524).
SET LOCAL lock_timeout = '10s';

-- The schema of version 7 cannot say that a list is required, so the contract reads every list as optional.
ALTER TABLE "CalendarSubscription" ALTER COLUMN "seasons" DROP NOT NULL;
ALTER TABLE "CatalogPublication" ALTER COLUMN "affectedArtistIds" DROP NOT NULL;
ALTER TABLE "CatalogPublication" ALTER COLUMN "fields" DROP NOT NULL;
ALTER TABLE "EditionLineupDayAllocation" ALTER COLUMN "dates" DROP NOT NULL;
ALTER TABLE "EditionOverview" ALTER COLUMN "sourceUrls" DROP NOT NULL;
ALTER TABLE "Passkey" ALTER COLUMN "transports" DROP NOT NULL;
ALTER TABLE "RunningOrder" ALTER COLUMN "performanceIds" DROP NOT NULL;

-- The contract knows unique indexes, and these were created as constraints with the same names.
ALTER TABLE "EditionLifecycleReviewDecision" DROP CONSTRAINT "EditionLifecycleReviewDecision_auditId_key";
CREATE UNIQUE INDEX "EditionLifecycleReviewDecision_auditId_key" ON "EditionLifecycleReviewDecision"("auditId");
ALTER TABLE "EditionLifecycleReviewDecision" DROP CONSTRAINT "EditionLifecycleReviewDecision_snapshotId_key";
CREATE UNIQUE INDEX "EditionLifecycleReviewDecision_snapshotId_key" ON "EditionLifecycleReviewDecision"("snapshotId");
ALTER TABLE "EditionOrganizer" DROP CONSTRAINT "EditionOrganizer_publicationId_key";
CREATE UNIQUE INDEX "EditionOrganizer_publicationId_key" ON "EditionOrganizer"("publicationId");
ALTER TABLE "IngestionCandidate" DROP CONSTRAINT "IngestionCandidate_attemptId_key";
CREATE UNIQUE INDEX "IngestionCandidate_attemptId_key" ON "IngestionCandidate"("attemptId");
ALTER TABLE "Session" DROP CONSTRAINT "Session_tokenHash_key";
CREATE UNIQUE INDEX "Session_tokenHash_key" ON "Session"("tokenHash");
ALTER TABLE "ShareLink" DROP CONSTRAINT "ShareLink_documentId_key";
CREATE UNIQUE INDEX "ShareLink_documentId_key" ON "ShareLink"("documentId");
ALTER TABLE "ShareLink" DROP CONSTRAINT "ShareLink_slug_key";
CREATE UNIQUE INDEX "ShareLink_slug_key" ON "ShareLink"("slug");
ALTER TABLE "SpotifyConnection" DROP CONSTRAINT "SpotifyConnection_userId_key";
CREATE UNIQUE INDEX "SpotifyConnection_userId_key" ON "SpotifyConnection"("userId");
ALTER TABLE "SyncDocument" DROP CONSTRAINT "SyncDocument_userId_kind_key";
CREATE UNIQUE INDEX "SyncDocument_userId_kind_key" ON "SyncDocument"("userId", "kind");
ALTER TABLE "User" DROP CONSTRAINT "User_email_key";
CREATE UNIQUE INDEX "User_email_key" ON "User"("email");

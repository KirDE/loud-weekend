-- Production still has these, but schema.prisma does not, because nothing reads them (#1235). Do not run this file.
-- A later migration takes these statements over, after the release that stopped using the columns, a read-only
-- count of the stored values and a verified backup. A database that began with Prisma 8 never had them.
-- DropForeignKey
ALTER TABLE "IngestionAttempt" DROP CONSTRAINT IF EXISTS "IngestionAttempt_priorAttemptId_fkey";

-- AlterTable
ALTER TABLE "EditionArrivalFact" DROP COLUMN IF EXISTS "supportingSourceUrl";

-- AlterTable
ALTER TABLE "FestivalSource" DROP COLUMN IF EXISTS "httpEtag",
DROP COLUMN IF EXISTS "httpLastModified";

-- AlterTable
ALTER TABLE "IngestionAttempt" DROP COLUMN IF EXISTS "priorAttemptId",
DROP COLUMN IF EXISTS "retryCount";

-- DropTable
DROP TABLE IF EXISTS "IngestionSourceState";

-- Still in the database but no longer in schema.prisma, because nothing reads them (#1235). Do not run this file.
-- A later migration takes these statements over, after the release that stopped using the columns, a read-only
-- count of the stored values and a verified backup.
-- DropForeignKey
ALTER TABLE "IngestionAttempt" DROP CONSTRAINT "IngestionAttempt_priorAttemptId_fkey";

-- AlterTable
ALTER TABLE "EditionArrivalFact" DROP COLUMN "supportingSourceUrl";

-- AlterTable
ALTER TABLE "FestivalSource" DROP COLUMN "httpEtag",
DROP COLUMN "httpLastModified";

-- AlterTable
ALTER TABLE "IngestionAttempt" DROP COLUMN "priorAttemptId",
DROP COLUMN "retryCount";

-- DropTable
DROP TABLE "IngestionSourceState";

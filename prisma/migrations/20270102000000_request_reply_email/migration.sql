CREATE TABLE "FestivalSubmissionReply" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "submissionId" TEXT NOT NULL,
  "addressHash" TEXT NOT NULL,
  "submitterHash" TEXT,
  "email" TEXT,
  "language" TEXT NOT NULL,
  "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "sentAt" TIMESTAMP(3),
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "FestivalSubmissionReply_submissionId_fkey" FOREIGN KEY ("submissionId")
    REFERENCES "FestivalSubmission"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "FestivalSubmissionReply_submissionId_addressHash_key"
  ON "FestivalSubmissionReply"("submissionId", "addressHash");
CREATE INDEX "FestivalSubmissionReply_nextAttemptAt_idx" ON "FestivalSubmissionReply"("nextAttemptAt");
CREATE INDEX "FestivalSubmissionReply_requestedAt_idx" ON "FestivalSubmissionReply"("requestedAt");

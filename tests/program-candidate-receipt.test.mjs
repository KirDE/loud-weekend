import assert from "node:assert/strict";
import { test } from "node:test";
import { OPERATOR_ID } from "../lib/admin-operator-identity.ts";
import { readProgramCandidateApproval } from "../lib/ingestion/recipes/program-candidate-receipt.ts";
import { programCandidateApprovalAction } from "../lib/ingestion/recipes/review-receipt.ts";
import { bridges } from "../lib/transaction-bridge.ts";
import { storedRows } from "./support/stored-rows.mjs";

const digest = "a".repeat(64);
const captureId = "0cadee23-2e32-48bd-873b-1951313f5bfc";
const attemptPinId = "34b1ab24-1d97-4cc7-9724-0318cc2e723a";
const completedAt = "2026-12-24T10:00:00.000Z";
const reviewedAt = "2026-12-24T11:00:00.000Z";

function readApprovedRoster(count) {
  const artistIds = Array.from({ length: count }, (_, index) => `artist-${index}`);
  const audits = {
    [programCandidateApprovalAction]: {
      id: "audit",
      actorId: OPERATOR_ID,
      actorLabel: "administrator",
      metadata: {
        version: 1,
        intent: { captureId, manifestSha256: digest, decisionSha256: digest },
        attemptPinId,
        publicationId: "publication",
        reviewedAt,
        completedAt,
        eventId: digest,
        roster: [{ field: "lineup", artistIds }],
      },
    },
    "ingestion.recipe.stage": {
      metadata: { captureId, manifestSha256: digest, attemptPinId },
    },
  };
  const capture = {
    id: captureId,
    pinId: attemptPinId,
    manifestSha256: digest,
    draft: { editionId: "edition" },
    pin: { revision: 1, generation: 1 },
  };
  const candidate = {
    reviewState: "PUBLISHED",
    publishable: false,
    reviewActor: OPERATOR_ID,
    reviewedAt: new Date(reviewedAt),
    publishedAt: new Date(reviewedAt),
    attempt: { endedAt: new Date(completedAt), recipeCaptureId: captureId, run: {} },
  };
  const publication = {
    id: "publication",
    source: "INGESTION",
    fields: ["lineup"],
    affectedArtistIds: artistIds.toSorted(),
    evidence: {},
  };
  const approvals = [audits[programCandidateApprovalAction]];
  const tx = {
    adminAuditEntry: { findMany: async () => approvals },
    catalogPublication: { findUnique: async () => publication },
  };
  const stored = {
    AdminAuditEntry: ({ action }) => [audits[action]],
    IngestionCandidate: [candidate],
    ImporterRecipeCaptureRun: [capture],
  };
  bridges.set(tx, Promise.resolve(storedRows(stored)));
  return readProgramCandidateApproval(tx, "candidate");
}

test("an approved first line-up of up to 500 acts stays readable from its receipt", async () => {
  const approval = await readApprovedRoster(500);
  assert.equal(approval.status, "approved");
  assert.equal(approval.roster[0].artistIds.length, 500);
  assert.equal((await readApprovedRoster(501)).status, "invalid");
});

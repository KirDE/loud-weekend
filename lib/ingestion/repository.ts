import { createHash } from "node:crypto";
import type { JsonValue } from "@prisma/orm-postgres/contract-builder";
import type { DatabaseReader } from "../database.ts";
import { INGESTION_SCHEMA_VERSION, type FestivalCandidate, type IngestionResult } from "./types.ts";

export const INGESTION_POLICY_VERSION = "2026-08-29";
export const MAX_EVIDENCE_EXCERPT = 2_000;

export async function createIngestionRun(
  { orm }: DatabaseReader,
  input: {
    trigger: "SCHEDULE" | "MANUAL" | "API" | "TEST";
    sourceCommit: string;
    totalSources: number;
    startedAt?: Date;
  },
) {
  return orm.public.IngestionRun.create({ schemaVersion: INGESTION_SCHEMA_VERSION, ...input });
}

/** The stored form of a candidate's evidence; publication compares it with the persisted rows. */
export function candidateEvidenceRows(candidate: FestivalCandidate) {
  return candidate.evidence.map((e) => ({
    field: e.field as string,
    sourceUrl: e.sourceUrl,
    excerpt: e.excerpt?.slice(0, MAX_EVIDENCE_EXCERPT),
    contentHash:
      e.contentHash ??
      createHash("sha256")
        .update(e.excerpt ?? JSON.stringify(candidate[e.field] ?? null))
        .digest("hex"),
    observedValue: (candidate[e.field] ?? null) as JsonValue,
    observedAt: new Date(e.observedAt),
    adapter: e.adapter ?? "festival-extractor-v1",
  }));
}

/** Store a reconciled candidate inside the caller's existing attempt and source transaction. */
export async function recordIngestionCandidate(
  tx: DatabaseReader,
  {
    runId,
    attemptId,
    festivalSlug,
    sourceYear,
    supersedesId,
    result,
  }: {
    runId: string;
    attemptId: string;
    festivalSlug: string;
    sourceYear?: number;
    supersedesId?: string;
    result: IngestionResult;
  },
) {
  const { IngestionCandidate, IngestionDiff, IngestionEvidence } = tx.orm.public;
  const candidate = await IngestionCandidate.create({
    runId,
    attemptId,
    festivalSlug,
    schemaVersion: result.schemaVersion,
    sourceEdition: result.candidate.startDate,
    sourceYear,
    normalized: result.candidate as JsonValue,
    warnings: result.candidate.warnings,
    publishable: result.publishable,
    supersedesId,
  });
  const evidence = candidateEvidenceRows(result.candidate);
  if (evidence.length)
    await IngestionEvidence.createAll(
      evidence.map((row) => ({ candidateId: candidate.id, ...row })),
    );
  if (result.changes.length)
    await IngestionDiff.createAll(
      result.changes.map((d) => ({
        candidateId: candidate.id,
        field: d.field,
        beforeValue: (d.before ?? null) as JsonValue,
        afterValue: (d.after ?? null) as JsonValue,
        reviewRequired: d.reviewRequired,
        policyVersion: INGESTION_POLICY_VERSION,
      })),
    );
  return candidate;
}

export async function finishIngestionRun(
  { orm }: DatabaseReader,
  runId: string,
  endedAt = new Date(),
) {
  const { IngestionAttempt, IngestionRun } = orm.public;
  const grouped = await IngestionAttempt.where({ runId })
    .groupBy("status")
    .aggregate((rows) => ({ all: rows.count(), errors: rows.count("error") }));
  const counts = Object.fromEntries(
    grouped.map(({ status, all, errors }) => [status, status === "FAILED" ? all : all - errors]),
  );
  const partial = grouped.reduce(
    (sum, { status, errors }) => sum + (status === "FAILED" ? 0 : errors),
    0,
  );
  const successful = (counts.UNCHANGED ?? 0) + (counts.REVIEW ?? 0) + (counts.PUBLISHABLE ?? 0);
  const failed = (counts.FAILED ?? 0) + partial;
  return IngestionRun.where({ id: runId }).updateFirst({
    endedAt,
    status: failed ? (successful || partial ? "PARTIAL" : "FAILED") : "COMPLETED",
    successful,
    unchanged: counts.UNCHANGED ?? 0,
    reviewRequired: grouped.find(({ status }) => status === "REVIEW")?.all ?? 0,
    publishable: counts.PUBLISHABLE ?? 0,
    failed,
  });
}

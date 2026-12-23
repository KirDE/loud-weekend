import { createHash } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { INGESTION_SCHEMA_VERSION, type FestivalCandidate, type IngestionResult } from "./types.ts";

export const INGESTION_POLICY_VERSION = "2026-08-29";
export const MAX_EVIDENCE_EXCERPT = 2_000;

type Client = PrismaClient | Prisma.TransactionClient;

export async function createIngestionRun(
  db: Client,
  input: {
    trigger: "SCHEDULE" | "MANUAL" | "API" | "TEST";
    sourceCommit: string;
    totalSources: number;
    startedAt?: Date;
  },
) {
  return db.ingestionRun.create({ data: { schemaVersion: INGESTION_SCHEMA_VERSION, ...input } });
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
    observedValue: (candidate[e.field] ?? null) as Prisma.InputJsonValue,
    observedAt: new Date(e.observedAt),
    adapter: e.adapter ?? "festival-extractor-v1",
  }));
}

/** Store a reconciled candidate inside the caller's existing attempt and source transaction. */
export async function recordIngestionCandidate(
  tx: Prisma.TransactionClient,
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
  const candidate = await tx.ingestionCandidate.create({
    data: {
      runId,
      attemptId,
      festivalSlug,
      schemaVersion: result.schemaVersion,
      sourceEdition: result.candidate.startDate,
      sourceYear,
      normalized: result.candidate as Prisma.InputJsonValue,
      warnings: result.candidate.warnings,
      publishable: result.publishable,
      supersedesId,
    },
  });
  const evidence = candidateEvidenceRows(result.candidate);
  if (evidence.length)
    await tx.ingestionEvidence.createMany({
      data: evidence.map((row) => ({ candidateId: candidate.id, ...row })),
    });
  if (result.changes.length)
    await tx.ingestionDiff.createMany({
      data: result.changes.map((d) => ({
        candidateId: candidate.id,
        field: d.field,
        beforeValue: (d.before ?? null) as Prisma.InputJsonValue,
        afterValue: (d.after ?? null) as Prisma.InputJsonValue,
        reviewRequired: d.reviewRequired,
        policyVersion: INGESTION_POLICY_VERSION,
      })),
    });
  return candidate;
}

/** Record the successful observation of a primary festival source in its acknowledgement transaction. */
export function recordSuccessfulIngestionCheck(
  db: Client,
  festivalSlug: string,
  endedAt: Date,
  id: string,
) {
  return db.ingestionSourceState.upsert({
    where: { festivalSlug },
    create: { festivalSlug, lastSuccessfulCheck: endedAt, lastAttemptId: id },
    update: { lastSuccessfulCheck: endedAt, lastAttemptId: id },
  });
}

export async function finishIngestionRun(db: Client, runId: string, endedAt = new Date()) {
  const grouped = await db.ingestionAttempt.groupBy({
    by: ["status"],
    where: { runId },
    _count: { _all: true, error: true },
  });
  const counts = Object.fromEntries(
    grouped.map(({ status, _count }) => [
      status,
      status === "FAILED" ? _count._all : _count._all - _count.error,
    ]),
  );
  const partial = grouped.reduce(
    (sum, { status, _count }) => sum + (status === "FAILED" ? 0 : _count.error),
    0,
  );
  const successful = (counts.UNCHANGED ?? 0) + (counts.REVIEW ?? 0) + (counts.PUBLISHABLE ?? 0);
  const failed = (counts.FAILED ?? 0) + partial;
  return db.ingestionRun.update({
    where: { id: runId },
    data: {
      endedAt,
      status: failed ? (successful || partial ? "PARTIAL" : "FAILED") : "COMPLETED",
      successful,
      unchanged: counts.UNCHANGED ?? 0,
      reviewRequired: grouped.find(({ status }) => status === "REVIEW")?._count._all ?? 0,
      publishable: counts.PUBLISHABLE ?? 0,
      failed,
    },
  });
}

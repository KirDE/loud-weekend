import { editionOrganizerSourceUrl } from "./adapters/edition-organizer.ts";
import {
  EDITION_ORGANIZER_ADAPTER,
  isEditionOrganizerUrl,
  organizerObservation,
} from "./edition-organizer-collector.ts";
import { campingSourceFilters, isCampingSourceUrl } from "./adapters/camping-guidance.ts";
import { overviewSourceUrls } from "./adapters/festival-overview.ts";
import { admissionSources } from "./adapters/admission-sources.ts";
import { stockProofSources } from "./adapters/stock-proof-sources.ts";
import { queueImportEvent } from "./import-event-queue.ts";
import { createHash } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { lockLegacySourceExecution } from "../sources/repository.ts";
import { INGESTION_SCHEMA_VERSION, type IngestionResult } from "./types.ts";

export const INGESTION_POLICY_VERSION = "2026-08-29";
export const MAX_EVIDENCE_EXCERPT = 2_000;

type Client = PrismaClient | Prisma.TransactionClient;
type AttemptInput = {
  runId: string;
  festivalSlug: string;
  requestedUrl: string;
  finalUrl?: string;
  httpStatus?: number;
  durationMs: number;
  retryCount?: number;
  error?: string;
  startedAt: Date;
  endedAt: Date;
  result?: IngestionResult;
  sourceLease?: { id: string; owner: string; updatedAt: Date };
  legacySource?: Parameters<typeof lockLegacySourceExecution>[1];
};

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

// Only reviewed independent endpoints are excluded. Do not infer scope from
// caller-supplied candidate fields (a failed request has no candidate at all).
const independentTicketUrls = [
  ...stockProofSources.map(({ url }) => url),
  ...admissionSources.map(({ url }) => url),
];
export const isIndependentTicketUrl = (url: string) => independentTicketUrls.includes(url);
const attemptScope = (
  festivalSlug: string,
  requestedUrl?: string,
): Prisma.IngestionAttemptWhereInput => {
  const organizerUrl = editionOrganizerSourceUrl(festivalSlug);
  const legacy = { recipeCaptureId: null };
  return requestedUrl
    ? { ...legacy, requestedUrl }
    : {
        ...legacy,
        requestedUrl: {
          notIn: [
            ...independentTicketUrls,
            ...overviewSourceUrls(festivalSlug),
            ...(organizerUrl ? [organizerUrl] : []),
          ],
        },
        NOT: campingSourceFilters,
      };
};

const editionOrganizerCandidateFields = new Set([
  "schemaVersion",
  "festivalSlug",
  "sourceUrl",
  "fetchedAt",
  "organizer",
  "evidence",
  "warnings",
  "observedEditionYears",
]);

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
  if (result.candidate.evidence.length)
    await tx.ingestionEvidence.createMany({
      data: result.candidate.evidence.map((e) => ({
        candidateId: candidate.id,
        field: e.field,
        sourceUrl: e.sourceUrl,
        excerpt: e.excerpt?.slice(0, MAX_EVIDENCE_EXCERPT),
        contentHash:
          e.contentHash ??
          createHash("sha256")
            .update(e.excerpt ?? JSON.stringify(result.candidate[e.field] ?? null))
            .digest("hex"),
        observedValue: (result.candidate[e.field] ?? null) as Prisma.InputJsonValue,
        observedAt: new Date(e.observedAt),
        adapter: e.adapter ?? "festival-extractor-v1",
      })),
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

export async function persistAttempt(db: PrismaClient, input: AttemptInput) {
  return db.$transaction(async (tx) => {
    if (input.legacySource) {
      if (
        input.sourceLease ||
        input.legacySource.festivalSlug !== input.festivalSlug ||
        input.legacySource.url !== input.requestedUrl
      )
        throw new Error("Legacy ingestion source does not match the attempt");
      await lockLegacySourceExecution(tx, input.legacySource);
    }
    const {
      arrival,
      overview,
      camping,
      organizer: editionOrganizer,
    } = input.result?.candidate ?? {};
    const organizer = arrival ?? overview ?? camping ?? editionOrganizer;
    if (Boolean(input.sourceLease) !== Boolean(organizer) || (camping && (arrival || overview)))
      throw new Error("Organizer observations require a source lease");
    if (
      arrival &&
      overview &&
      (arrival.editionId !== overview.editionId ||
        arrival.editionYear !== overview.editionYear ||
        arrival.festivalSlug !== overview.festivalSlug)
    )
      throw new Error("Shared organizer observations must refer to the same edition");
    if (editionOrganizer) {
      const observation = organizerObservation.parse(editionOrganizer);
      const result = input.result!;
      const [document, ...otherDocuments] = result.candidate.evidence;
      if (
        arrival ||
        overview ||
        camping ||
        result.publishable ||
        !result.reviewReasons.length ||
        result.changes.length ||
        observation.sourceId !== input.sourceLease?.id ||
        observation.festivalSlug !== input.festivalSlug ||
        observation.sourceUrl !== input.requestedUrl ||
        !isEditionOrganizerUrl(input.festivalSlug, input.requestedUrl) ||
        !document ||
        otherDocuments.length ||
        document.field !== "organizer" ||
        document.adapter !== EDITION_ORGANIZER_ADAPTER ||
        document.sourceUrl !== observation.sourceUrl ||
        document.contentHash !== observation.contentHash ||
        document.excerpt !== observation.excerpt ||
        document.observedAt !== observation.observedAt ||
        Object.keys(result.candidate).some((key) => !editionOrganizerCandidateFields.has(key))
      )
        throw new Error("Invalid edition organizer review candidate");
    }
    if (input.sourceLease) {
      const lease = input.sourceLease;
      const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM "FestivalSource"
        WHERE id = ${lease.id} AND "leaseOwner" = ${lease.owner}
          AND enabled = true AND "configurationBackfilledAt" IS NOT NULL
          AND "leaseRecipeRevision" IS NULL
          AND "festivalSlug" = ${input.festivalSlug} AND url = ${input.requestedUrl}
          AND "editionId" = ${organizer?.editionId ?? null}
          AND "editionYear" = ${organizer?.editionYear ?? null}
          AND "updatedAt" = (${lease.updatedAt.toISOString()}::timestamptz AT TIME ZONE 'UTC')
          AND "leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
        FOR UPDATE
      `;
      if (rows.length !== 1) throw new Error("Ingestion source lease is no longer active");
      if (editionOrganizer) {
        const exactEdition = await tx.$queryRaw<{ id: string }[]>`
          SELECT e.id FROM "FestivalEdition" e JOIN "FestivalSource" s ON s."editionId" = e.id
          JOIN "Festival" f ON f.id = e."festivalId"
          WHERE s.id = ${lease.id} AND s."festivalId" = f.id AND f.slug = ${input.festivalSlug}
            AND e.id = ${editionOrganizer.editionId}
            AND e.year = ${editionOrganizer.editionYear} AND s."editionYear" = e.year
            AND e."recordState" = 'CURRENT'
            AND e."startDate" = ${editionOrganizer.startDate}::date
            AND e."endDate" = ${editionOrganizer.endDate}::date
            AND s."parserKey" = 'manual_review' AND s.strategies = ARRAY['manual_review']::text[]
            AND s."fetchUrl" IS NULL AND s."followLinkPattern" IS NULL
            AND (s."requestHeaders" IS NULL OR s."requestHeaders" = 'null'::jsonb)
            AND s."deprecatedAt" IS NULL
          FOR SHARE OF e, f
        `;
        if (exactEdition.length !== 1) throw new Error("Edition organizer binding changed");
      }
    }
    const result = input.result;
    const independent =
      isIndependentTicketUrl(input.requestedUrl) ||
      isEditionOrganizerUrl(input.festivalSlug, input.requestedUrl) ||
      isCampingSourceUrl(input.festivalSlug, input.requestedUrl) ||
      overviewSourceUrls(input.festivalSlug).includes(input.requestedUrl);
    const scope = attemptScope(input.festivalSlug, independent ? input.requestedUrl : undefined);
    const status = !result
      ? "FAILED"
      : result.reviewReasons.length
        ? "REVIEW"
        : result.publishable
          ? "PUBLISHABLE"
          : "UNCHANGED";
    const previous = await tx.ingestionAttempt.findFirst({
      where: { festivalSlug: input.festivalSlug, ...scope },
      orderBy: { endedAt: "desc" },
      select: { id: true },
    });
    const attempt = await tx.ingestionAttempt.create({
      data: {
        runId: input.runId,
        festivalSlug: input.festivalSlug,
        requestedUrl: input.requestedUrl,
        finalUrl: input.finalUrl,
        httpStatus: input.httpStatus,
        durationMs: input.durationMs,
        retryCount: input.retryCount ?? 0,
        error: input.error,
        parserVersions: { extractor: INGESTION_SCHEMA_VERSION },
        status,
        startedAt: input.startedAt,
        endedAt: input.endedAt,
        priorAttemptId: previous?.id,
      },
    });
    if (result) {
      const prior = await tx.ingestionCandidate.findFirst({
        where: { festivalSlug: input.festivalSlug, attempt: scope },
        orderBy: { createdAt: "desc" },
        select: { id: true },
      });
      await recordIngestionCandidate(tx, {
        runId: input.runId,
        attemptId: attempt.id,
        festivalSlug: input.festivalSlug,
        sourceYear: result.candidate.startDate
          ? Number(result.candidate.startDate.slice(0, 4))
          : organizer?.editionYear,
        supersedesId: prior?.id,
        result,
      });
    }
    if (result && !input.error && !independent)
      await recordSuccessfulIngestionCheck(tx, input.festivalSlug, input.endedAt, attempt.id);
    const sources = await tx.festivalSource.findMany({
      where: { enabled: true, festivalSlug: input.festivalSlug, url: input.requestedUrl },
      select: { id: true },
    });
    for (const source of sources)
      await queueImportEvent(tx, attempt.id + "-" + source.id, {
        kind: "source",
        sourceId: source.id,
        attemptId: attempt.id,
      });
    return attempt;
  });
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

export const ingestionQueries = {
  runHistory: (db: Client, take = 50) =>
    db.ingestionRun.findMany({ orderBy: { startedAt: "desc" }, take, include: { attempts: true } }),
  latestResult: (db: Client, festivalSlug: string, requestedUrl?: string) =>
    db.ingestionAttempt.findFirst({
      where: { festivalSlug, ...attemptScope(festivalSlug, requestedUrl) },
      orderBy: { endedAt: "desc" },
      include: { candidate: { include: { evidence: true, diffs: true } } },
    }),
  candidateHistory: (db: Client, festivalSlug: string) =>
    db.ingestionCandidate.findMany({
      where: { festivalSlug },
      orderBy: { createdAt: "desc" },
      include: { evidence: true },
    }),
  diffHistory: (db: Client, festivalSlug: string) =>
    db.ingestionDiff.findMany({
      where: { candidate: { festivalSlug } },
      orderBy: { createdAt: "desc" },
    }),
  sourceStates: (db: Client) =>
    db.ingestionSourceState.findMany({ select: { festivalSlug: true, lastSuccessfulCheck: true } }),
  lastSuccessfulCheck: (db: Client, festivalSlug: string, requestedUrl: string) =>
    db.ingestionAttempt.findFirst({
      where: {
        festivalSlug,
        ...attemptScope(festivalSlug, requestedUrl),
        status: { not: "FAILED" },
        error: null,
      },
      orderBy: { endedAt: "desc" },
      select: { endedAt: true },
    }),
  lastSuccessfulExtraction: (db: Client, festivalSlug: string, requestedUrl?: string) =>
    db.ingestionEvidence.findFirst({
      where: { candidate: { festivalSlug, attempt: attemptScope(festivalSlug, requestedUrl) } },
      orderBy: { observedAt: "desc" },
      select: { observedAt: true },
    }),
  consecutiveFailures: async (db: Client, festivalSlug: string, requestedUrl?: string) => {
    const attempts = await db.ingestionAttempt.findMany({
      where: { festivalSlug, ...attemptScope(festivalSlug, requestedUrl) },
      orderBy: { endedAt: "desc" },
      take: 100,
      select: { status: true, error: true },
    });
    const firstSuccess = attempts.findIndex(({ status, error }) => status !== "FAILED" && !error);
    return firstSuccess === -1 ? attempts.length : firstSuccess;
  },
};

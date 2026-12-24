import type { PrismaClient } from "@prisma/client";
import { claimableSource } from "./due-health.ts";
import { recipeSelectionAction } from "./recipes/program-selection.ts";

/** What a stored run proves about its page. Each reason is also the key of its label. */
type RunReason = "otherEditionRead" | "nothingAnnounced" | "resultPending" | "reasonUnknown";
type SourceReason = RunReason | "recipeMissing" | "checkFailed" | "neverChecked";

const announced = { status: "ANNOUNCED" } as const;

/**
 * Current editions without dates or acts, and why each enabled source supplies none.
 * docs/ingestion-health.md#current-editions-without-dates-or-lineup describes the reasons.
 */
export async function missingFactDiagnostics(db: PrismaClient) {
  const editions = await db.festivalEdition.findMany({
    where: {
      recordState: "CURRENT",
      OR: [{ startDate: null }, { endDate: null }, { lineup: { none: announced } }],
    },
    select: {
      id: true,
      year: true,
      startDate: true,
      endDate: true,
      festival: { select: { slug: true } },
      lineup: { where: announced, select: { id: true }, take: 1 },
      sources: {
        where: { enabled: true },
        select: { id: true, url: true, consecutiveFailures: true },
        orderBy: { url: "asc" },
      },
    },
    orderBy: { festival: { slug: "asc" } },
  });
  const ids = editions.flatMap(({ sources }) => sources.map(({ id }) => id));
  const [claimable, runs] = await Promise.all([
    db.festivalSource.findMany({
      where: { ...claimableSource, id: { in: ids } },
      select: { id: true },
    }),
    readLatestRuns(db, ids),
  ]);
  const claimed = new Set(claimable.map(({ id }) => id));
  const reasons = new Map(runs.map(({ sourceId, reason }) => [sourceId, reason]));
  return editions.map(({ id, year, startDate, endDate, festival, lineup, sources }) => ({
    id,
    slug: festival.slug,
    year,
    datesMissing: !startDate || !endDate,
    lineupMissing: !lineup.length,
    sources: sources.map(({ id, url, consecutiveFailures }) => {
      const reason: SourceReason = !claimed.has(id)
        ? "recipeMissing"
        : consecutiveFailures
          ? "checkFailed"
          : (reasons.get(id) ?? "neverChecked");
      return { id, url, reason };
    }),
  }));
}

export type MissingFactDiagnostics = Awaited<ReturnType<typeof missingFactDiagnostics>>;

/** The newest run of each source at its present address. The selection receipt states what its recipe proves. */
function readLatestRuns(db: PrismaClient, sourceIds: string[]) {
  return db.$queryRaw<{ sourceId: string; reason: RunReason }[]>`
    SELECT s.id AS "sourceId", CASE
      WHEN run."observedYears" <> '[]' AND NOT run."observedYears" @> to_jsonb(s."editionYear")
        THEN 'otherEditionRead'
      WHEN run.status = 'REVIEW' AND run."reviewState" = 'PENDING' AND run."recipeCaptureId" IS NOT NULL
        THEN 'resultPending'
      WHEN run.status = 'UNCHANGED' AND (receipt."afterValue" -> 'archiveProof' IS NOT NULL
        OR receipt."afterValue" #> '{programProof,authority,evidenceAuthority,archiveOnly}' = 'true')
        THEN 'otherEditionRead'
      WHEN run.status = 'UNCHANGED' AND receipt."afterValue"
        #> '{programProof,authority,evidenceAuthority,storedVerification,noAnnouncement}' = 'true'
        THEN 'nothingAnnounced'
      ELSE 'reasonUnknown' END AS reason
    FROM "FestivalSource" s
    JOIN LATERAL (
      SELECT a.status, a."recipeCaptureId", pin.generation, c."reviewState",
        c.normalized -> 'observedEditionYears' AS "observedYears"
      FROM "IngestionAttempt" a
      LEFT JOIN "ImporterRecipeCaptureRun" capture ON capture.id = a."recipeCaptureId"
      LEFT JOIN "RecipeAttemptPin" pin ON pin.id = capture."attemptPinId"
      LEFT JOIN "IngestionCandidate" c ON c."attemptId" = a.id
      WHERE a."festivalSlug" = s."festivalSlug" AND a."requestedUrl" = s.url
        AND (a."recipeCaptureId" IS NULL OR capture."sourceId" = s.id)
      ORDER BY a."endedAt" DESC
      LIMIT 1
    ) run ON true
    LEFT JOIN "AdminAuditEntry" receipt ON receipt.action = ${recipeSelectionAction}
      AND receipt."resourceKey" = s.id
      AND receipt."afterValue" -> 'generation' = to_jsonb(run.generation)
    WHERE s.id = ANY(${sourceIds})
  `;
}

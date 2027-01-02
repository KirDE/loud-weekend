import { or } from "@prisma/orm-postgres/orm-client";
import { param } from "@prisma/orm-postgres/runtime";
import type { Database } from "../database.ts";
import { isClaimable } from "./due-health.ts";
import { recipeSelectionAction } from "./recipes/program-selection.ts";

/** What a stored run proves about its page. Each reason is also the key of its label. */
type RunReason = "otherEditionRead" | "nothingAnnounced" | "resultPending" | "reasonUnknown";
type SourceReason = RunReason | "recipeMissing" | "checkFailed" | "neverChecked";

/**
 * Current editions without dates or acts, and why each enabled source supplies none.
 * docs/ingestion-health.md#current-editions-without-dates-or-lineup describes the reasons.
 */
export async function missingFactDiagnostics(database: Database) {
  const { FestivalEdition, FestivalSource } = database.orm.public;
  const incomplete = await FestivalEdition.where({ recordState: "CURRENT" })
    .where((edition) =>
      or(
        edition.startDate.isNull(),
        edition.endDate.isNull(),
        edition.lineup.none({ status: "ANNOUNCED" }),
      ),
    )
    .select("id", "year", "startDate", "endDate")
    .include("festival", (festival) => festival.select("slug"))
    .include("lineup", (entry) => entry.where({ status: "ANNOUNCED" }).select("id").limit(1))
    .include("sources", (source) =>
      source
        .where({ enabled: true })
        .orderBy((row) => row.url.asc())
        .select("id", "url", "consecutiveFailures"),
    )
    .all();
  const editions = incomplete.toSorted((a, b) => (a.festival!.slug < b.festival!.slug ? -1 : 1));
  const ids = editions.flatMap(({ sources }) => sources.map(({ id }) => id));
  const [claimable, runs] = await Promise.all([
    FestivalSource.where(isClaimable)
      .where((source) => source.id.in(ids))
      .select("id")
      .all(),
    readLatestRuns(database, ids),
  ]);
  const claimed = new Set(claimable.map(({ id }) => id));
  const reasons = new Map(runs.map(({ sourceId, reason }) => [sourceId, reason]));
  return editions.map(({ id, year, startDate, endDate, festival, lineup, sources }) => ({
    id,
    slug: festival!.slug,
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
async function readLatestRuns(database: Database, sourceIds: string[]) {
  const runs = database.raw.sql`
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
    WHERE s.id IN (
      SELECT jsonb_array_elements_text(${param(sourceIds, { codecId: "pg/jsonb@1" })}::jsonb)
    )
  `;
  const plan = runs.returnsRow({ sourceId: "pg/text@1", reason: "pg/text@1" }).build();
  return (await database.query(plan)) as { sourceId: string; reason: RunReason }[];
}

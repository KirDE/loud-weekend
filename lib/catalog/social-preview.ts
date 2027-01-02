import { artistAliasIndex } from "./artist-aliases.ts";
import { and } from "@prisma/orm-postgres/orm-client";
import { readApprovedEditionLifecyclesInSnapshot } from "../ingestion/edition-lifecycle-proposal-store.ts";
import { database, type DatabaseReader } from "../database.ts";
import { listValues } from "../database-values.ts";
import type { Language } from "../language-preference.ts";
import {
  festivalPreviewDate,
  festivalPreviewHiatus,
  type PreviewCard,
  type PreviewKind,
} from "../social-preview.ts";
import { isArtistEdition } from "./season-attendance.ts";

type EditionScope = { id: string; year: number };
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parserEvidenceKind(
  evidence: unknown,
  id: string,
  field: string,
  edition: EditionScope,
): "legacy" | "scoped-refresh" | undefined {
  if (!isRecord(evidence)) return undefined;
  if (evidence.adminChangeId !== id) return undefined;

  let entries = evidence.sourceEvidence;
  let kind: "legacy" | "scoped-refresh" = "legacy";
  if (isRecord(entries)) {
    if (
      entries.kind !== "scoped-refresh" ||
      entries.editionId !== edition.id ||
      entries.editionYear !== edition.year
    )
      return undefined;
    kind = "scoped-refresh";
    entries = entries.evidence;
  }
  const hasField =
    Array.isArray(entries) &&
    entries.some(
      (item) =>
        isRecord(item) &&
        item.field === field &&
        typeof item.sourceUrl === "string" &&
        /^https?:\/\//i.test(item.sourceUrl),
    );
  return hasField ? kind : undefined;
}

async function publishedHeadliners(
  tx: DatabaseReader,
  slug: string,
  edition: EditionScope,
  roster: { id: string; name: string }[],
  hasProvenance: boolean,
) {
  if (!roster.length) return [];
  const receipts = await tx.orm.public.CatalogPublication.where({
    festivalSlug: slug,
    editionYear: edition.year,
  })
    .where((row) => row.source.in(["ADMIN", "INGESTION"]))
    .where((row) => tx.raw.sql`'headliners' = ANY(${row.fields})`.returns("pg/bool@1"))
    .orderBy([(row) => row.createdAt.desc(), (row) => row.id.desc()])
    .select("id", "source", "sourceId", "evidence")
    .all();
  const reviewedKind = (receipt: (typeof receipts)[number]) =>
    receipt.source === "ADMIN" && receipt.sourceId.startsWith("admin:")
      ? parserEvidenceKind(receipt.evidence, receipt.sourceId.slice(6), "headliners", edition)
      : undefined;
  // An unsupported replacement invalidates all earlier roster proof; a scoped
  // refresh can carry independent proof only for names it actually retains.
  const resetAt = receipts.findIndex(
    (receipt) => receipt.source === "ADMIN" && reviewedKind(receipt) !== "scoped-refresh",
  );
  const active = resetAt < 0 ? receipts : receipts.slice(0, resetAt + 1);
  const reset = resetAt < 0 ? undefined : receipts[resetAt];
  const provenanceApplies = hasProvenance && (!reset || reset.sourceId.startsWith("openclaw:"));
  const reviewed = active.filter(reviewedKind);
  if (provenanceApplies && !reviewed.length) return roster.slice(0, 2).map(({ name }) => name);

  const changes = reviewed.length
    ? await tx.orm.public.AdminChange.where({
        resourceKind: "FESTIVAL",
        resourceKey: slug,
        field: "headliners",
        status: "APPROVED",
      })
        .where((change) => change.id.in(reviewed.map(({ sourceId }) => sourceId.slice(6))))
        .where((change) =>
          change.parserRun.some((run) =>
            and(run.festivalSlug.eq(slug), run.status.in(["SUCCEEDED", "PARTIAL"])),
          ),
        )
        .select("id", "beforeValue", "afterValue")
        .all()
    : [];
  const changesBySource = new Map(changes.map((change) => [`admin:${change.id}`, change]));
  const receiptIds = new Map(
    active.filter(({ source }) => source === "INGESTION").map(({ id, sourceId }) => [sourceId, id]),
  );
  const diffs = receiptIds.size
    ? await tx.orm.public.IngestionDiff.where({ field: "headliners", reviewRequired: false })
        .where((diff) =>
          diff.candidate.some((candidate) =>
            and(
              candidate.festivalSlug.eq(slug),
              candidate.reviewState.eq("PUBLISHED"),
              candidate.catalogueVersion.in([...receiptIds.values()]),
              candidate.evidence.some({ field: "headliners" }),
            ),
          ),
        )
        .select("afterValue")
        .include("candidate", (candidate) => candidate.select("id", "catalogueVersion"))
        .all()
    : [];
  const additions = new Map<string, string[]>();
  for (const { afterValue, candidate } of diffs) {
    const sourceId = `ingestion:${candidate!.id}`;
    if (
      typeof afterValue === "string" &&
      receiptIds.get(sourceId) === candidate!.catalogueVersion
    ) {
      const names = additions.get(sourceId) ?? [];
      names.push(afterValue);
      additions.set(sourceId, names);
    }
  }
  if (!changes.length && !additions.size) return [];

  const artists = await tx.orm.public.Artist.select("id", "slug", "name", "aliases").all();
  const lookup = artistAliasIndex(
    artists.map((artist) => ({ ...artist, aliases: listValues(artist.aliases) })),
    { orthography: true },
  );
  const artistIds = (names: readonly unknown[]) =>
    new Set(
      names.flatMap((name) => {
        if (typeof name !== "string") return [];
        const matches = lookup(name);
        return matches.length === 1 ? [matches[0].id] : [];
      }),
    );
  const verified = new Set<string>();
  let eligible = new Set(roster.map(({ id }) => id));
  let baselineAllowed = provenanceApplies;
  for (const receipt of active) {
    if (receipt.source === "INGESTION") {
      for (const id of artistIds(additions.get(receipt.sourceId) ?? [])) {
        if (eligible.has(id)) verified.add(id);
      }
      continue;
    }
    if (receipt.sourceId.startsWith("openclaw:")) break;

    const change = changesBySource.get(receipt.sourceId);
    const kind = reviewedKind(receipt);
    if (!Array.isArray(change?.afterValue) || !kind) {
      baselineAllowed = false;
      break;
    }
    const after = artistIds(change.afterValue);
    if (kind === "legacy") {
      for (const id of after) if (eligible.has(id)) verified.add(id);
      break;
    }
    if (!Array.isArray(change.beforeValue)) {
      baselineAllowed = false;
      break;
    }
    const before = artistIds(change.beforeValue);
    for (const id of after) if (eligible.has(id) && !before.has(id)) verified.add(id);
    eligible = new Set([...eligible].filter((id) => before.has(id) && after.has(id)));
  }
  if (baselineAllowed) for (const id of eligible) verified.add(id);
  return roster
    .filter(({ id }) => verified.has(id))
    .slice(0, 2)
    .map(({ name }) => name);
}

export async function readSocialPreview(
  kind: PreviewKind,
  slug: string,
  language: Language,
  year?: number,
): Promise<PreviewCard | null> {
  if (kind === "artists") {
    const artist = await database.orm.public.Artist.where({ slug }).select("name").first();
    // The public artist page selects profiles by billing name, not by provider identity.
    const publicBilling =
      artist &&
      (await database.orm.public.LineupEntry.where({ status: "ANNOUNCED" })
        .where((entry) => entry.artist.some({ name: artist.name }))
        .where((entry) => entry.edition.some(isArtistEdition))
        .select("id")
        .first());
    return artist && publicBilling ? { kind, language, name: artist.name } : null;
  }

  return database.transaction(
    async (tx) => {
      const editions = tx.orm.public.FestivalEdition.where((row) =>
        and(row.festival.some({ slug }), row.recordState.in(["CURRENT", "ARCHIVED"])),
      );
      const edition = await (year === undefined ? editions : editions.where({ year }))
        .select("id", "year", "recordState", "startDate", "endDate")
        .include("festival", (festival) => festival.select("name"))
        .include("archivedFestival", (festival) => festival.select("name"))
        .include("provenance", (source) =>
          source.where((row) => row.field.in(["lineup", "headliners"])).select("field"),
        )
        .include("lineup", (entry) =>
          entry
            .where({ billing: "HEADLINER", status: "ANNOUNCED" })
            .orderBy((row) => row.position.asc())
            .select("id")
            .include("artist", (artist) => artist.select("id", "name")),
        )
        .include("lineupDays", (day) =>
          day.where({ status: "CANCELLED" }).select("artistId", "startDate", "endDate"),
        )
        .first();
      if (!edition) return null;
      if (edition.recordState === "CURRENT") {
        const lifecycles = await readApprovedEditionLifecyclesInSnapshot(tx, [edition.id]);
        if (lifecycles.get(edition.id)?.lifecycle === "hiatus") {
          return {
            kind,
            language,
            name: edition.festival!.name,
            detail: festivalPreviewHiatus(edition.year, language),
          };
        }
      }
      const startDate = edition.startDate ?? undefined;
      const endDate = edition.endDate ?? undefined;
      // As on the pages, a review by day applies only to the edition dates it was made for.
      const cancelled = new Set(
        edition.lineupDays
          .filter((day) => day.startDate === startDate && day.endDate === endDate)
          .map(({ artistId }) => artistId),
      );
      const headliners = await publishedHeadliners(
        tx,
        slug,
        edition,
        edition.lineup.map(({ artist }) => artist!).filter(({ id }) => !cancelled.has(id)),
        edition.provenance.length > 0,
      );
      return {
        kind,
        language,
        name: (edition.archivedFestival ?? edition.festival!).name,
        detail: festivalPreviewDate(edition.year, language, { startDate, endDate }),
        headliners: headliners.length ? headliners : undefined,
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

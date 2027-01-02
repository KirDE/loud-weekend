import { auditEntryView, type ReviewChange } from "@/lib/admin";
import { readLastFestivalSearch } from "@/lib/festival-suggestions/last-search";
import { readFestivalSuggestion } from "@/lib/festival-suggestions/suggestion";
import { readNewFestivalDraft } from "@/lib/submission-new-festival";
import { readFollowOnDraft } from "@/lib/submission-follow-on-edition";
import { readSubmissionEditionLink } from "@/lib/submission-edition-link";
import { AdminConsole } from "@/components/AdminConsole";
import { currentAdmin } from "@/lib/admin-access";
import { parseAdminQueue } from "@/lib/admin-queue";
import { adminSnapshot } from "@/lib/admin-store";
import { readPlaylistGaps } from "@/lib/catalog/playlist-gaps";
import { getCatalog } from "@/lib/catalog/repository";
import { database } from "@/lib/database";
import { db } from "@/lib/db";
import { lineupPageDiagnostics } from "@/lib/ingestion/lineup-pages";
import { missingActDiagnostics } from "@/lib/ingestion/missing-acts";
import { missingFactDiagnostics } from "@/lib/ingestion/missing-facts";
import { listTicketOfferReviewEditions } from "@/lib/ingestion/ticket-offer-proposal-store";
import { redirect } from "next/navigation";

export const metadata = { title: "Administration | Loud Weekend" };
export const dynamic = "force-dynamic";

export default async function AdminPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (!(await currentAdmin())) redirect("/?admin=forbidden");
  const params = await searchParams;
  const queueQuery = parseAdminQueue(params);
  const [snapshot, catalog, ticketOfferEditions, lineupPages] = await Promise.all([
    adminSnapshot(queueQuery),
    getCatalog(),
    listTicketOfferReviewEditions(database),
    lineupPageDiagnostics(db),
  ]);
  const { festivals, editions, artists } = catalog;
  const playlistGaps = await readPlaylistGaps(database, catalog);
  const missingFacts = await missingFactDiagnostics(db);
  const missingActs = await missingActDiagnostics(db);
  const festivalSearch = await readLastFestivalSearch(database);
  const targets = await database.orm.public.FestivalEdition.where({ recordState: "CURRENT" })
    .where((edition) => edition.lifecycleProposals.some())
    .select("id", "year")
    .include("festival", (festival) => festival.select("slug", "officialUrl"))
    .all();
  const lifecycleTargets = targets.map((target) => ({ ...target, festival: target.festival! }));
  return (
    <AdminConsole
      initialSection={params.section === "diagnostics" ? "diagnostics" : "review"}
      queueQuery={queueQuery}
      queues={snapshot.queues}
      lifecycleTargets={lifecycleTargets}
      ticketOfferEditions={ticketOfferEditions}
      editionOptions={editions.map(({ slug, name, editionYear, recordState }) => ({
        slug,
        name,
        year: editionYear,
        current: recordState === "current",
      }))}
      playlistGaps={playlistGaps}
      sourceHealth={snapshot.sourceHealth}
      lineupPages={lineupPages}
      missingFacts={missingFacts}
      missingActs={missingActs}
      festivalSearch={festivalSearch}
      submissions={snapshot.submissions.map((item) => ({
        reference: item.publicReference,
        name: item.name,
        year: item.editionYear,
        officialUrl: item.officialUrl,
        notes: item.notes,
        status: item.status.toLowerCase() as "pending" | "approved" | "rejected",
        submittedAt: item.submittedAt.toISOString(),
        editionLink: readSubmissionEditionLink(item.audit),
        followOnDraft: readFollowOnDraft(item.audit),
        newFestivalDraft: readNewFestivalDraft(item.audit),
        suggestion: readFestivalSuggestion(item.audit),
        audit: item.audit.map((entry) => ({
          action: entry.action,
          at: entry.createdAt.toISOString(),
        })),
      }))}
      festivals={festivals}
      artists={artists.map(({ slug, name, biography, links }) => ({
        slug,
        name,
        biography,
        verifiedOfficialSite: links.some(
          ({ label, source, verified }) =>
            label === "Official site" && source === "official" && verified,
        ),
        officialUrl: links.find(
          ({ label, source }) => label === "Official site" && source === "official",
        )?.url,
        siteCandidates: links
          .filter(
            ({ label, source, verified }) =>
              label === "Official site" && source === "musicbrainz" && !verified,
          )
          .map(({ url }) => url),
        socialCandidates: links
          .filter(
            ({ label, source, verified }) =>
              label === "Social profile" && source === "musicbrainz" && !verified,
          )
          .map(({ url }) => url),
      }))}
      initialChanges={snapshot.changes.map((item) => ({
        id: item.id,
        festival: item.resourceKey,
        field: item.field,
        current: JSON.stringify(item.beforeValue),
        detected: JSON.stringify(item.afterValue),
        source: JSON.stringify(item.sourceEvidence),
        confidence: item.confidence ?? 0,
        status: item.status.toLowerCase() as ReviewChange["status"],
        conflict: item.status === "CONFLICT",
        removal: (item.sourceEvidence as Pick<ReviewChange, "removal"> | null)?.removal,
      }))}
      parserRuns={snapshot.runs.map((item) => ({
        id: item.id,
        festival: item.festivalSlug,
        source: item.adapter,
        status:
          item.status === "SUCCEEDED"
            ? "healthy"
            : item.status === "FAILED"
              ? "failed"
              : item.status === "RUNNING"
                ? "running"
                : "warning",
        lastRun: item.startedAt.toISOString(),
        durationMs: item.durationMs ?? 0,
        extracted: item.extracted,
        message: item.message,
        log: item.log,
      }))}
      auditEntries={snapshot.audit.map(auditEntryView)}
    />
  );
}

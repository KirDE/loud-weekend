import type { Database } from "../database.ts";
import { readOfficialPage } from "../festival-suggestions/official-page.ts";
import { prepareFollowOnEdition } from "../ingestion/follow-on-preparation.ts";
import { requestPublic } from "../public-request.ts";
import { sameOfficialSite } from "../submission-edition-link.ts";
import { readFollowOnDraft } from "../submission-follow-on-edition.ts";

const refuse = (reason: string) => ({ status: "refused" as const, reason });

/**
 * Prepare the review of the next edition of a known festival from a page that the reviewer names. The service
 * reads the page itself, so the evidence has the same origin as that of a regular check.
 */
export async function prepareRequestedEdition(
  database: Database,
  reference: string,
  { slug, evidenceUrl }: { slug: string; evidenceUrl: string },
  { request = requestPublic, now = new Date() } = {},
) {
  const { Festival, FestivalSubmission } = database.orm.public;
  const asked = await FestivalSubmission.where({ publicReference: reference })
    .select("status", "editionYear")
    .first();
  if (!asked) return null;
  if (asked.status === "REJECTED") return refuse("alreadyDeclined");
  const festival = await Festival.where({ slug })
    .select("officialUrl")
    .include("editions", (editions) =>
      editions
        .where({ recordState: "CURRENT", year: asked.editionYear - 1 })
        .select("year")
        .include("sources", (sources) => sources.select("id").limit(1)),
    )
    .first();
  const [current] = festival?.editions ?? [];
  const [source] = current?.sources ?? [];
  if (!festival || !source) return refuse("notNextEdition");
  if (!sameOfficialSite(evidenceUrl, festival.officialUrl)) return refuse("evidenceSite");
  const page = await readOfficialPage(evidenceUrl, festival.officialUrl, request);
  if (!page) return refuse("pageUnavailable");
  const review = await prepareFollowOnEdition(
    database,
    { sourceId: source.id, editionYear: current.year },
    { ...page, observedAt: now.toISOString() },
    { renew: true },
  );
  if (!review) return refuse("editionNotAnnounced");
  if (review.status === "REJECTED") return refuse("reviewRejected");
  const draft = readFollowOnDraft(review.audit);
  return {
    status: "completed" as const,
    review: { reference: review.publicReference, status: review.status, ...draft },
  };
}

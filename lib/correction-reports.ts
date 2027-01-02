import { createHash, createHmac } from "node:crypto";
import { isArtistEdition } from "./catalog/season-attendance";
import { clientAddress } from "./client-address";
import { lockInTransaction, type Database, type DatabaseReader } from "./database";
import { officialCorrectionUrl, type CorrectionReportInput } from "./correction-report-input";

export function correctionReporterHash(headers: Headers, secret: string) {
  return createHmac("sha256", secret)
    .update(`corrections:${clientAddress(headers)}`)
    .digest("hex");
}

async function resolveTarget(database: Database, input: CorrectionReportInput) {
  if (input.target === "edition") {
    const { FestivalEdition } = database.orm.public;
    const edition = await FestivalEdition.where({ year: input.year })
      .where((row) => row.festival.some({ slug: input.slug }))
      .select("id", "year", "ticketsUrl")
      .include("festival", (festival) => festival.select("name", "officialUrl"))
      .include("archivedFestival", (festival) => festival.select("name", "officialUrl"))
      .first();
    return edition
      ? {
          targetName: (edition.archivedFestival ?? edition.festival!).name,
          editionId: edition.id,
          editionYear: edition.year,
          artistId: null,
          knownUrls: [
            // The page of an archived edition links the website of its year, which may be offline today.
            edition.archivedFestival?.officialUrl ?? null,
            edition.festival!.officialUrl,
            input.kind === "TICKETS" ? edition.ticketsUrl : null,
          ],
        }
      : null;
  }

  const artist = await database.orm.public.Artist.where({ slug: input.slug })
    .where((row) => row.appearances.some((act) => act.edition.some(isArtistEdition)))
    .select("id", "name")
    .include("links", (links) => links.where({ source: "official", verified: true }).select("url"))
    .include("appearances", (acts) =>
      acts
        .where((act) => act.edition.some(isArtistEdition))
        .select("id")
        .include("edition", (edition) =>
          edition.select("id").include("festival", (festival) => festival.select("officialUrl")),
        ),
    )
    .first();
  return artist
    ? {
        targetName: artist.name,
        editionId: null,
        editionYear: null,
        artistId: artist.id,
        knownUrls: [
          ...artist.links.map((link) => link.url),
          ...artist.appearances.map((appearance) => appearance.edition!.festival!.officialUrl),
        ],
      }
    : null;
}

export async function submitCorrection(
  database: Database,
  input: CorrectionReportInput,
  reporterHash: string,
) {
  const target = await resolveTarget(database, input);
  if (!target) return "missing";
  const { knownUrls, ...identity } = target;
  const sourceUrl = officialCorrectionUrl(input.sourceUrl, knownUrls);
  if (!sourceUrl) return "source";

  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify([
        identity.editionId ?? identity.artistId,
        input.target,
        input.kind,
        sourceUrl,
        input.notes.replace(/\s+/g, " "),
      ]),
    )
    .digest("hex");

  return database.transaction(async (tx) => {
    // Serialize admissions to make global limits and deduplication hold across workers.
    await lockInTransaction(tx, "loud-weekend-correction-intake");
    const { CorrectionReport } = tx.orm.public;
    const now = Date.now();
    const recent = CorrectionReport.where((report) =>
      report.submittedAt.gte(new Date(now - 60 * 60 * 1000)),
    );
    const { all } = await recent.aggregate((reports) => ({ all: reports.count() }));
    const { own } = await recent
      .where({ reporterHash })
      .aggregate((reports) => ({ own: reports.count() }));
    if (all >= 100 || own >= 5) return "limited";
    const existing = await CorrectionReport.where({ fingerprint })
      .where((report) => report.submittedAt.gte(new Date(now - 24 * 60 * 60 * 1000)))
      .select("id")
      .first();
    if (existing) return "duplicate";
    await CorrectionReport.create({
      ...identity,
      kind: input.kind,
      sourceUrl,
      notes: input.notes || null,
      fingerprint,
      reporterHash,
    });
    return "accepted";
  });
}

export async function decideCorrection(
  database: DatabaseReader,
  id: string,
  reviewerId: string,
  status: "ACCEPTED" | "DISMISSED",
) {
  const decided = await database.orm.public.CorrectionReport.where({
    id,
    status: "PENDING",
  }).updateAndCount({ status, reviewerId, reviewedAt: new Date() });
  return decided === 1;
}

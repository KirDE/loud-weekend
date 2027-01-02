import type { DatabaseReader, Row } from "../database.ts";
import { notificationEventsForChanges } from "../ingestion/notification-events.ts";
import type { ChangeKind, FestivalChange } from "../ingestion/types.ts";
import { stageFestivalAlert, type PublicationEffects } from "./publication-effects.ts";

/** Both dates form one interval and both lists one roster, but a draft gets a decision for each field. */
const otherHalves = new Map([
  ["startDate", "endDate"],
  ["endDate", "startDate"],
  ["headliners", "lineup"],
  ["lineup", "headliners"],
]);

type AppliedChange = {
  field: string;
  before?: unknown;
  after?: unknown;
  added?: string[];
  removed?: string[];
};
type Receipt = Pick<Row<"CatalogPublication">, "festivalSlug" | "editionYear"> & {
  evidence: unknown;
};
type CurrentEdition = { startDate?: string; endDate?: string; announced: string[] };

/** The other date or list of the same draft: its value, whether it is undecided, and its publication. */
export async function readOtherHalf(
  database: DatabaseReader,
  change: { draftId?: string | null; field: string },
) {
  const field = otherHalves.get(change.field);
  if (!field || !change.draftId) return null;
  const { AdminChange, CatalogPublication } = database.orm.public;
  const other = await AdminChange.where({ draftId: change.draftId, field }).first();
  if (!other) return null;
  const sourceId = `admin:${other.id}`;
  return {
    field,
    afterValue: other.afterValue,
    pending: other.status === "PENDING",
    publication: await CatalogPublication.where({ sourceId }).first(),
  };
}

/** The changes that still hold. While an alert waited, someone may have changed the edition again. */
function alertedChanges(receipts: Receipt[], edition: CurrentEdition): FestivalChange[] {
  const reviews = receipts.map(
    ({ evidence }) => evidence as { correction?: boolean; changes?: AppliedChange[] },
  );
  const left = reviews.flatMap(({ changes = [] }) =>
    changes.flatMap(({ removed = [] }) => removed),
  );
  const isAnnounced = (name: string) => edition.announced.includes(name);
  // An artist who left one list and joined the other only moved.
  const isNew = (name: string) => isAnnounced(name) && !left.includes(name);
  return reviews
    .flatMap(({ correction, changes = [] }) => (correction ? [] : changes))
    .flatMap(({ field, before, after, added = [], removed = [] }): FestivalChange[] => {
      const change = (kind: ChangeKind, values: Pick<FestivalChange, "before" | "after">) => ({
        kind,
        field,
        ...values,
        reviewRequired: false,
      });
      const values = {
        before: before ? String(before) : undefined,
        after: String(after).toLowerCase(),
      };
      if (field === "ticketStatus") return [change("ticket_status_changed", values)];
      // A withdrawn or replaced date leaves nothing to announce.
      if (field === "startDate" || field === "endDate")
        return after && after === edition[field] ? [change("date_changed", values)] : [];
      const act = field === "headliners" ? "headliner" : "artist";
      return [
        ...removed
          .filter((name) => !isAnnounced(name))
          .map((name) => change(`${act}_removed`, { before: name })),
        ...added.filter(isNew).map((name) => change(`${act}_added`, { after: name })),
      ];
    });
}

async function alertsFor(database: DatabaseReader, receipts: Receipt[]) {
  const { festivalSlug: slug, editionYear } = receipts[0];
  const edition = await database.orm.public.FestivalEdition.where({ year: editionYear })
    .where((row) => row.festival.some({ slug }))
    .select("startDate", "endDate")
    .include("festival", (festival) => festival.select("name"))
    .include("lineup", (lineup) =>
      lineup
        .where({ status: "ANNOUNCED" })
        .select("id")
        .include("artist", (artist) => artist.select("name")),
    )
    .firstOrThrow();
  const startDate = edition.startDate ?? undefined;
  const endDate = edition.endDate ?? undefined;
  return notificationEventsForChanges(
    { slug, name: edition.festival!.name, editionYear, startDate, endDate },
    alertedChanges(receipts, {
      startDate,
      endDate,
      announced: edition.lineup.map(({ artist }) => artist!.name),
    }),
    new Date().toISOString(),
  );
}

/** The alert of an approved change. It waits while the other half of the draft is undecided. */
export async function adminFestivalAlert(
  database: DatabaseReader,
  receipt: Receipt & { evidence: { correction?: boolean } },
  other: Awaited<ReturnType<typeof readOtherHalf>>,
): Promise<PublicationEffects["festivalAlert"]> {
  const correction = receipt.evidence.correction && {
    none: "The editor marked this change as a correction",
  };
  const waiting = { none: "The alert waits for the other date or list of the draft" };
  if (other?.pending) return correction || waiting;
  const alerts = await alertsFor(database, [
    ...(other?.publication ? [other.publication] : []),
    receipt,
  ]);
  return alerts.length ? alerts : correction || alerts;
}

/** A decision that publishes nothing still ends the wait of the approved other half. */
export async function releaseWaitingAlert(
  database: DatabaseReader,
  change: Parameters<typeof readOtherHalf>[1],
) {
  const publication = (await readOtherHalf(database, change))?.publication;
  if (publication)
    await stageFestivalAlert(database, publication, await alertsFor(database, [publication]));
}

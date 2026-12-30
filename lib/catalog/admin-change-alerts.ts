import type { CatalogPublication, Prisma } from "@prisma/client";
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
type Receipt = Pick<CatalogPublication, "festivalSlug" | "editionYear"> & { evidence: unknown };
type CurrentEdition = { startDate?: string; endDate?: string; announced: string[] };

/** The other date or list of the same draft: its value, whether it is undecided, and its publication. */
export async function readOtherHalf(
  db: Prisma.TransactionClient,
  change: { draftId?: string | null; field: string },
) {
  const field = otherHalves.get(change.field);
  if (!field || !change.draftId) return null;
  const other = await db.adminChange.findFirst({ where: { draftId: change.draftId, field } });
  if (!other) return null;
  const sourceId = `admin:${other.id}`;
  return {
    field,
    afterValue: other.afterValue,
    pending: other.status === "PENDING",
    publication: await db.catalogPublication.findUnique({ where: { sourceId } }),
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

async function alertsFor(db: Prisma.TransactionClient, receipts: Receipt[]) {
  const { festivalSlug: slug, editionYear } = receipts[0];
  const { festival, lineup, ...dates } = await db.festivalEdition.findFirstOrThrow({
    where: { year: editionYear, festival: { slug } },
    select: {
      startDate: true,
      endDate: true,
      festival: { select: { name: true } },
      lineup: { where: { status: "ANNOUNCED" }, select: { artist: { select: { name: true } } } },
    },
  });
  const [startDate, endDate] = [dates.startDate, dates.endDate].map((date) =>
    date?.toISOString().slice(0, 10),
  );
  return notificationEventsForChanges(
    { slug, name: festival.name, editionYear, startDate, endDate },
    alertedChanges(receipts, {
      startDate,
      endDate,
      announced: lineup.map(({ artist }) => artist.name),
    }),
    new Date().toISOString(),
  );
}

/** The alert of an approved change. It waits while the other half of the draft is undecided. */
export async function adminFestivalAlert(
  db: Prisma.TransactionClient,
  receipt: Receipt & { evidence: { correction?: boolean } },
  other: Awaited<ReturnType<typeof readOtherHalf>>,
): Promise<PublicationEffects["festivalAlert"]> {
  const correction = receipt.evidence.correction && {
    none: "The editor marked this change as a correction",
  };
  const waiting = { none: "The alert waits for the other date or list of the draft" };
  if (other?.pending) return correction || waiting;
  const alerts = await alertsFor(db, [...(other?.publication ? [other.publication] : []), receipt]);
  return alerts.length ? alerts : correction || alerts;
}

/** A decision that publishes nothing still ends the wait of the approved other half. */
export async function releaseWaitingAlert(
  db: Prisma.TransactionClient,
  change: Parameters<typeof readOtherHalf>[1],
) {
  const publication = (await readOtherHalf(db, change))?.publication;
  if (publication) await stageFestivalAlert(db, publication, await alertsFor(db, [publication]));
}

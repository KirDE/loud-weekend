import type { NotificationEventType } from "@prisma/client";
import { parseSeasonYear } from "../catalog/seasons.ts";
import type { Festival } from "../domain/festival.ts";
import type { FestivalChange } from "./types.ts";

export type PublishedNotificationEvent = {
  dedupeKey: string;
  festivalId: string;
  type: NotificationEventType;
  title: string;
  message: string;
  url: string;
  occurredAt: string;
  payload: { editionYear: number; change: FestivalChange; dateChanges?: FestivalChange[] };
};

const passSoldOut = (status?: string) => status === "sold_out" || status === "day_tickets_only";

const eventType = (change: FestivalChange): NotificationEventType | undefined => {
  if (change.kind === "artist_added" || change.kind === "headliner_added") return "ARTIST_ADDED";
  if (change.kind === "artist_removed" || change.kind === "headliner_removed")
    return "ARTIST_CANCELLED";
  if (change.kind === "date_changed") return "FESTIVAL_DATE_MOVED";
  if (change.kind === "timetable_published") return "TIMETABLE_PUBLISHED";
  // A changed ticket link alone does not establish that ordinary admission went on sale.
  if (change.kind === "ticket_status_changed") {
    // The last tickets were on sale already.
    if (change.after === "available" && change.before !== "low") return "TICKETS_ON_SALE";
    // Day tickets beside a sold-out pass are neither a new sale nor a second sellout.
    if (passSoldOut(change.after) && !passSoldOut(change.before)) return "TICKETS_SOLD_OUT";
  }
};

const stablePart = (value?: string) =>
  encodeURIComponent((value || "none").normalize("NFKC").trim().toLocaleLowerCase("en-US"));

export function notificationEventsForChanges(
  festival: Pick<Festival, "slug" | "name" | "editionYear" | "startDate" | "endDate">,
  changes: FestivalChange[],
  occurredAt: string,
): PublishedNotificationEvent[] {
  const editionYear = festival.editionYear ?? Number(festival.startDate?.slice(0, 4));
  if (!Number.isInteger(editionYear))
    throw new Error(`Festival ${festival.slug} has no edition identity`);
  // Only a recorded edition is a public destination. Preserve the legacy
  // identity fallback for deduplication and matching existing subscriptions.
  const linkYear = parseSeasonYear(String(festival.editionYear));
  const seriesUrl = `https://loudweekend.eu/festivals/${festival.slug}`;
  const url = linkYear === undefined ? seriesUrl : `${seriesUrl}/${linkYear}/`;
  // Both dates form one interval: its first change carries the only event, with the resulting dates.
  const dateChanges = changes.filter(({ kind }) => kind === "date_changed");
  const dateAfter = (name: "startDate" | "endDate") =>
    dateChanges.find(({ field }) => field === name)?.after ?? festival[name];
  const interval = [...new Set([dateAfter("startDate"), dateAfter("endDate")])]
    .filter(Boolean)
    .join(" to ");
  const datesMoved = dateChanges.some(({ before }) => before);
  return changes.flatMap((change) => {
    const isDate = change.kind === "date_changed";
    if (isDate && change !== dateChanges[0]) return [];
    let type = eventType(change);
    if (change.kind === "ticket_status_changed" && change.after === "low") type = "TICKETS_LOW";
    if (!type) return [];
    // Both sold-out states share one key: they are the same news.
    const isSellout = type === "TICKETS_SOLD_OUT";
    const subject = isDate
      ? interval
      : isSellout
        ? "sold_out"
        : change.after || change.before || change.field;
    const label = isDate
      ? `festival dates ${datesMoved ? "moved" : "announced"}`
      : type.replaceAll("_", " ").toLocaleLowerCase();
    return [
      {
        dedupeKey: `festival:${festival.slug}:${editionYear}:${type}:${stablePart(subject)}`,
        festivalId: `${festival.slug}:${editionYear}`,
        type,
        title: festival.name,
        message: isSellout ? "festival pass sold out" : `${label}: ${subject}`,
        url,
        occurredAt,
        payload: { editionYear, change, ...(isDate && { dateChanges }) },
      },
    ];
  });
}

// Match sequential recordChange upserts: the first event for a key wins,
// including its original payload, while later same-key changes add no event.
export function uniqueNotificationEvents(
  events: PublishedNotificationEvent[],
): PublishedNotificationEvent[] {
  const firstByKey = new Map<string, PublishedNotificationEvent>();
  for (const event of events)
    if (!firstByKey.has(event.dedupeKey)) firstByKey.set(event.dedupeKey, event);
  return [...firstByKey.values()];
}

/** A date or a ticket state can return, so every publication of it is a change of its own. */
const returning = new Set<NotificationEventType>([
  "FESTIVAL_DATE_MOVED",
  "TICKETS_ON_SALE",
  "TICKETS_LOW",
  "TICKETS_SOLD_OUT",
]);
export const eventOfPublication = (event: PublishedNotificationEvent, publicationId: string) =>
  returning.has(event.type)
    ? { ...event, dedupeKey: `${event.dedupeKey}:${publicationId}` }
    : event;

/** Use the same admission effects for protected publication and offline comparison. */
export function reviewedAdmissionEffects(
  festival: Parameters<typeof notificationEventsForChanges>[0],
  reviewedChanges: (FestivalChange & { evidence: unknown })[],
  observedAt: string,
) {
  const changes = reviewedChanges.map(({ evidence: _evidence, ...change }) => change);
  const notifications = uniqueNotificationEvents(
    notificationEventsForChanges(festival, changes, observedAt),
  );
  return { changes, notifications, playlistJobs: 0 };
}

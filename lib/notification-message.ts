import type { JsonValue } from "@prisma/orm-postgres/contract-builder";
import type { EnumValue } from "./database.ts";
import type { FestivalChange } from "./ingestion/types.ts";
import type { Language } from "./language-preference.ts";
import { alertCopy } from "./notification-copy.ts";
import { absolutePublicUrl } from "./public-url.ts";

type Event = {
  festivalId: string;
  type: EnumValue<"NotificationEventType">;
  title: string;
  message: string;
  url: string | null;
  payload: JsonValue;
};
type Channel = EnumValue<"NotificationChannel">;
type Line = { artists?: "added" | "cancelled"; state?: "dates" | "tickets"; text: string };

/** Telegram refuses longer texts, a push message has 4 KB for everything, and a mail stays readable. */
const maxLength: Record<Channel, number> = {
  TELEGRAM: 4096,
  WEB_PUSH: 1000,
  EMAIL: 20_000,
};
const artistsLast = (a: Event, b: Event) =>
  Number(a.type.startsWith("ARTIST_")) - Number(b.type.startsWith("ARTIST_"));

function dateRange(dates: string[], language: Language) {
  const [first, last] = dates.map((date) => new Date(date)).sort((a, b) => Number(a) - Number(b));
  return new Intl.DateTimeFormat(language === "en" ? "en-GB" : language, {
    dateStyle: "long",
    timeZone: "UTC",
  }).formatRange(first, last ?? first);
}

/** The change of one event. The message of an artist alert has only names, and a channel test has no change. */
function describe({ type, message, payload }: Event, language: Language): Line {
  const copy = alertCopy[language];
  const { change, dates } = (payload ?? {}) as { change?: FestivalChange; dates?: string[] };
  if (!change) return { text: message };
  const artist = change.after ?? change.before ?? change.field;
  if (type === "ARTIST_ADDED") return { artists: "added", text: artist };
  if (type === "ARTIST_CANCELLED") return { artists: "cancelled", text: artist };
  if (type === "FESTIVAL_DATE_MOVED")
    // Events recorded before December 2026 have their dates only in the English message.
    return {
      state: "dates",
      text: copy[message.includes("moved") ? "datesMoved" : "datesAnnounced"](
        dateRange(dates ?? message.match(/\d{4}-\d{2}-\d{2}/g) ?? [], language),
      ),
    };
  return {
    state: type === "TIMETABLE_PUBLISHED" ? undefined : "tickets",
    text: {
      TICKETS_ON_SALE: copy.onSale,
      TICKETS_LOW: copy.low,
      TICKETS_SOLD_OUT: copy.soldOut,
      TIMETABLE_PUBLISHED: copy.timetable,
    }[type],
  };
}

/** The largest count up to `max` that fits, at least 1. */
function largestFit(max: number, fits: (count: number) => boolean) {
  if (fits(max)) return max;
  let low = 1;
  while (max - low > 1) {
    const middle = Math.floor((low + max) / 2);
    if (fits(middle)) low = middle;
    else max = middle;
  }
  return low;
}

/** One message for all these changes. The same changes always give the same message in one language. */
export function composeMessage(channel: Channel, events: Event[], language: Language) {
  const copy = alertCopy[language];
  const festivals = [...Map.groupBy(events, (event) => event.festivalId).values()].map((group) => {
    // Long artist lists come last, so that a shortened message still names a moved date.
    const lines = group.toSorted(artistsLast).map((event) => describe(event, language));
    // A state that returned is named once, at its last place: the message ends with the current state.
    const latestFirst = lines.toReversed().map((line) => [JSON.stringify(line), line] as const);
    const changes = [...new Map(latestFirst).values()].reverse();
    // Only the last dates and the last ticket state still hold: a shortened message leaves out earlier ones first.
    const current = new Map(changes.map((line) => [line.state ?? line, line] as const)).values();
    return {
      name: group[0].title,
      url: group[0].url ?? undefined,
      changes,
      currentFirst: [...new Set([...current, ...changes])],
    };
  });
  const single = festivals.length === 1;
  const title = single ? festivals[0].name : copy.severalFestivals(festivals.length);
  const url = single ? festivals[0].url : undefined;
  const settings = { label: copy.settings, url: absolutePublicUrl("/notifications/") };
  /** Artists with the same news share one line. */
  const mergeArtists = (changes: Line[]) =>
    [...Map.groupBy(changes, (change) => change.artists ?? change)].map(([, [first, ...others]]) =>
      first.artists ? copy[first.artists]([first, ...others].map(({ text }) => text)) : first.text,
    );
  const render = (festivalCount: number, changeCount: number) => {
    const sections = festivals.slice(0, festivalCount).map((festival) => {
      const hidden = festival.changes.length - changeCount;
      const named = new Set(festival.currentFirst.slice(0, changeCount));
      const lines = mergeArtists(festival.changes.filter((change) => named.has(change)));
      if (hidden > 0) lines.push(copy.more(hidden));
      return (single ? lines : [festival.name, ...lines, festival.url]).filter(Boolean).join("\n");
    });
    const hidden = festivals.slice(festivalCount).flatMap(({ changes }) => changes).length;
    if (hidden)
      sections.push(`${copy.moreElsewhere(hidden)}\n${absolutePublicUrl("/announcements/")}`);
    return sections.join("\n\n");
  };
  const asText = (message: string) =>
    [message, url, "", `${settings.label}: ${settings.url}`]
      .filter((line) => line !== undefined)
      .join("\n");
  const fits = (message: string) => `${title}\n${asText(message)}`.length <= maxLength[channel];
  // Rather one change of each festival than all changes of the first ones.
  const festivalCount = largestFit(festivals.length, (count) => fits(render(count, 1)));
  const longest = Math.max(...festivals.map(({ changes }) => changes.length));
  const changeCount = largestFit(longest, (count) => fits(render(festivalCount, count)));
  const message = render(festivalCount, changeCount);
  // Email and Telegram send the text, and a browser shows the parts.
  return { title, text: asText(message), message, url, settings };
}

import type { NotificationChannel, NotificationEvent } from "@prisma/client";
import { absolutePublicUrl } from "./public-url.ts";

type Change = Pick<NotificationEvent, "festivalId" | "type" | "title" | "message" | "url">;

/** Telegram refuses longer texts, a push message has 4 KB for everything, and a mail stays readable. */
const maxLength: Record<NotificationChannel, number> = {
  TELEGRAM: 4096,
  WEB_PUSH: 1000,
  EMAIL: 20_000,
};
const artistLabel = /^artist \w+(?=: )/;
const artistsLast = (a: Change, b: Change) =>
  Number(a.type.startsWith("ARTIST_")) - Number(b.type.startsWith("ARTIST_"));
const more = (count: number) => `and ${count} more ${count === 1 ? "change" : "changes"}`;

/** "artist added: A" and "artist added: B" become "2 artists added: A, B". */
function mergeArtists(messages: string[]) {
  const groups = Map.groupBy(messages, (message) => message.match(artistLabel)?.[0] ?? message);
  return [...groups].map(([label, group]) => {
    if (group.length === 1) return group[0];
    const names = group.map((message) => message.slice(label.length + 2));
    return `${group.length} artists${label.slice("artist".length)}: ${names.join(", ")}`;
  });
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

/** One message for all these changes. The same changes always give the same message. */
export function composeMessage(channel: NotificationChannel, changes: Change[]) {
  const festivals = [...Map.groupBy(changes, (change) => change.festivalId).values()].map(
    (group) => ({
      name: group[0].title,
      url: group[0].url ?? undefined,
      // Long artist lists come last, so that a shortened message still names a moved date.
      messages: [...new Set(group.toSorted(artistsLast).map((change) => change.message))],
    }),
  );
  const single = festivals.length === 1;
  const title = single
    ? festivals[0].name
    : `Loud Weekend: changes at ${festivals.length} festivals`;
  const url = single ? festivals[0].url : undefined;
  const render = (festivalCount: number, changeCount: number) => {
    const sections = festivals.slice(0, festivalCount).map((festival) => {
      const hidden = festival.messages.length - changeCount;
      const lines = mergeArtists(festival.messages.slice(0, changeCount));
      if (hidden > 0) lines.push(more(hidden));
      return (single ? lines : [festival.name, ...lines, festival.url]).filter(Boolean).join("\n");
    });
    const hidden = festivals.slice(festivalCount).flatMap((festival) => festival.messages).length;
    if (hidden)
      sections.push(
        `${more(hidden)} at other festivals\n${absolutePublicUrl("/en/announcements/")}`,
      );
    return sections.join("\n\n");
  };
  const fits = (message: string) =>
    [title, message, url].filter(Boolean).join("\n").length <= maxLength[channel];
  // Rather one change of each festival than all changes of the first ones.
  const festivalCount = largestFit(festivals.length, (count) => fits(render(count, 1)));
  const longest = Math.max(...festivals.map((festival) => festival.messages.length));
  const changeCount = largestFit(longest, (count) => fits(render(festivalCount, count)));
  return { title, message: render(festivalCount, changeCount), url };
}

import { absolutePublicUrl } from "../public-url.ts";
import type { readPublicAnnouncements } from "./public-history.ts";
import { publicHistoryCopy } from "./public-history-copy.ts";

type Announcement = Awaited<ReturnType<typeof readPublicAnnouncements>>["entries"][number];

export const announcementsFeedUrl = new URL("feed.xml", absolutePublicUrl("/announcements/")).href;

// XML 1.0 does not allow most control characters, not even as a character reference.
const escapeXml = (text: string) =>
  text.replace(/\p{Cc}/gu, " ").replace(/[&<>]/g, (char) => `&#${char.charCodeAt(0)};`);

/**
 * Atom document for the newest announcements, which must not be empty.
 * Feed readers recognise the feed and its entries by their ids: never change the tag URIs.
 */
export function announcementsFeed(entries: Announcement[]) {
  const copy = publicHistoryCopy.en;
  const items = entries.map(({ id, slug, year, name, publishedAt, categories }) => {
    const changes = categories.map((category) => copy[category]).join(" · ");
    return `  <entry>
    <id>tag:loudweekend.eu,2026:publication:${id}</id>
    <title>${escapeXml(`${name} ${year}: ${changes}`)}</title>
    <updated>${publishedAt}</updated>
    <link href="${absolutePublicUrl(`/festivals/${encodeURIComponent(slug)}/${year}/`)}"/>
  </entry>
`;
  });
  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xml:lang="en">
  <id>tag:loudweekend.eu,2026:announcements</id>
  <title>Loud Weekend · ${copy.timeline}</title>
  <subtitle>${copy.intro}</subtitle>
  <updated>${entries[0].publishedAt}</updated>
  <author><name>Loud Weekend</name></author>
  <link rel="self" type="application/atom+xml" href="${announcementsFeedUrl}"/>
  <link href="${absolutePublicUrl("/en/announcements/")}"/>
${items.join("")}</feed>
`;
}

/** A file with its licence, in the shape of the `imageinfo` query of Wikimedia Commons. */
export const commonsAnswer = (
  metadata: Record<string, string | undefined> = {},
  info: Record<string, string | undefined> = {},
) => ({
  query: {
    pages: [
      {
        imageinfo: [
          {
            timestamp: "2020-05-01T00:00:00Z",
            sha1: "a".repeat(40),
            mime: "image/jpeg",
            thumburl: "https://upload.wikimedia.org/960px-Band.jpg?utm_source=commons",
            descriptionurl: "https://commons.wikimedia.org/wiki/File:Band.jpg",
            ...info,
            extmetadata: Object.fromEntries(
              Object.entries({
                License: "cc-by-sa-4.0",
                LicenseShortName: "CC BY-SA 4.0",
                LicenseUrl: "https://creativecommons.org/licenses/by-sa/4.0",
                Artist: '<a href="//commons.wikimedia.org/wiki/User:Jane">Jane Doe</a>',
                Categories: "Bands|Self-published work",
                Restrictions: "",
                ...metadata,
              }).map(([name, value]) => [name, { value }]),
            ),
          },
        ],
      },
    ],
  },
});

/** An article with its newest revisions, in the shape of the `revisions|pageprops|flagged` query. */
export const articleAnswer = (
  item: string,
  revisions: readonly (readonly [id: number, timestamp: string, tags?: readonly string[]])[],
  pageprops: Record<string, string> = {},
  /** The reviewed revisions, newest first. Not every article has a review state. */
  reviewed: readonly number[] = [],
) => ({
  query: {
    pages: [
      {
        title: "Band",
        pageprops: { wikibase_item: item, ...pageprops },
        revisions: revisions.map(([revid, timestamp, tags = []]) => ({
          revid,
          timestamp,
          tags,
          ...(reviewed.includes(revid) ? { flagged: { level: 0 } } : {}),
        })),
        ...(reviewed.length
          ? {
              flagged: {
                stable_revid: reviewed[0],
                // The first edit after the last reviewed revision.
                pending_since: revisions.filter(([revid]) => revid > reviewed[0]).at(-1)?.[1],
              },
            }
          : {}),
      },
    ],
  },
});

export const introductionAnswer = (html: string) => ({
  parse: { text: `<div class="mw-parser-output">${html}</div>` },
});

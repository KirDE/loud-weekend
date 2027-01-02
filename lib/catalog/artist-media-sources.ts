import { load } from "cheerio";
import { z } from "zod";
import type { Language } from "../language-preference.ts";

export const commonsFileAnswer = z.object({
  query: z.object({
    pages: z.array(
      z.object({
        imageinfo: z
          .tuple([
            z.object({
              timestamp: z.string(),
              sha1: z.string(),
              mime: z.string(),
              thumburl: z.string(),
              descriptionurl: z.string(),
              extmetadata: z.record(z.string(), z.object({ value: z.unknown() })),
            }),
          ])
          .optional(),
      }),
    ),
  }),
});
export type CommonsPicture = {
  /** The scaled file, which is copied once. */
  downloadUrl: string;
  sha1: string;
  sourceUrl: string;
  author: string | null;
  license: string;
  licenseUrl: string | null;
};

// Copies, changes and commercial use are allowed. Any other licence is refused, also an unknown one.
const freeLicense = /^(?:cc0(?:-|$)|pd(?:-|$)|cc-by(?:-sa)?-\d\.\d(?:-|$))/;
const publicDomain = /^(?:cc0|pd)/;
/** Any use is allowed if the author is named. Commons gives this licence no code and no address. */
const attributionOnly = "Attribution";
/** Commons marks a file whose licence is in doubt with a category. */
const doubtful =
  /deletion|copyright violation|(?:missing|lacking|without|no) (?!SDC).*(?:permission|source|licen[cs]e|author)/i;
/** An error or vandalism is usually corrected within a day. */
export const settledMs = 24 * 60 * 60_000;
const plainText = (html: unknown) =>
  load(String(html ?? ""))("body")
    .text()
    .replace(/\s+/g, " ")
    .trim();
const wikimediaUrl = (value: unknown) => {
  const url = URL.parse(String(value));
  return url?.protocol === "https:" && url.hostname.endsWith(".wikimedia.org") ? url : null;
};

/** The caption names the author in full, because the licence asks for it. A longer credit does not fit there. */
const maxCredit = 500;

/**
 * The picture of a Commons file. `null`: not everything that its licence asks for is known. `undefined`: somebody
 * has just replaced the file, so it can show anything.
 */
export function commonsPicture(answer: unknown, now: Date): CommonsPicture | null | undefined {
  const [page] = commonsFileAnswer.parse(answer).query.pages;
  const file = page?.imageinfo?.[0];
  if (!file || !/^image\/(?:jpeg|png|webp|tiff)$/.test(file.mime)) return null;
  const field = (name: string) => plainText(file.extmetadata[name]?.value);
  const code = field("License").toLowerCase();
  const licenseName = field("LicenseShortName");
  const author = field("Attribution") || field("Artist");
  const licenseUrl = URL.parse(field("LicenseUrl").replace(/^(?:http:)?\/\//, "https://"));
  const download = wikimediaUrl(file.thumburl);
  const source = wikimediaUrl(file.descriptionurl);
  if (
    !(code ? freeLicense.test(code) : licenseName === attributionOnly) ||
    !/^(?:personality(?: rights)?)?$/i.test(field("Restrictions")) ||
    field("Categories")
      .split("|")
      .some((category) => doubtful.test(category)) ||
    !download ||
    !source
  )
    return null;
  if ((!publicDomain.test(code) && !author) || author.length > maxCredit) return null;
  if (code.startsWith("cc-by") && licenseUrl?.hostname !== "creativecommons.org") return null;
  if (now.getTime() - Date.parse(file.timestamp) < settledMs) return undefined;
  return {
    downloadUrl: download.origin + download.pathname,
    sha1: file.sha1,
    sourceUrl: source.href,
    author: author || null,
    license: licenseName || code,
    licenseUrl: licenseUrl?.hostname === "creativecommons.org" ? licenseUrl.href : null,
  };
}

const articleAnswer = z.object({
  query: z.object({
    pages: z.array(
      z.object({
        title: z.string(),
        missing: z.boolean().optional(),
        pageprops: z
          .object({ wikibase_item: z.string().optional(), disambiguation: z.string().optional() })
          .optional(),
        revisions: z
          .array(
            z.object({
              revid: z.number(),
              timestamp: z.string(),
              tags: z.array(z.string()),
              flagged: z.object({}).optional(),
            }),
          )
          .optional(),
        flagged: z
          .object({ stable_revid: z.number(), pending_since: z.string().optional() })
          .optional(),
      }),
    ),
  }),
});

/**
 * The newest revision of an article that stood for a day and was not taken back later, so that the page does
 * not copy vandalism. The German Wikipedia hides an edit of a new or unregistered author until somebody has
 * reviewed it, so only the reviewed revisions of a German article count.
 * `null`: this is not an article about the artist. `undefined`: no such revision is known.
 */
export function settledRevision(answer: unknown, language: Language, item: string, now: Date) {
  const [page] = articleAnswer.parse(answer).query.pages;
  const { wikibase_item, disambiguation } = page?.pageprops ?? {};
  if (!page || page.missing || wikibase_item !== item || disambiguation !== undefined) return null;
  const review = language === "de" ? page.flagged : undefined;
  const revisions = page.revisions?.filter(({ flagged }) => flagged || !review) ?? [];
  // Every listed edit waits for its review. The reviewed revision is older than the first edit that waits.
  if (review?.pending_since && !revisions.length)
    revisions.push({ revid: review.stable_revid, timestamp: review.pending_since, tags: [] });
  let replacedAt = now.getTime();
  for (const { revid, timestamp, tags } of revisions) {
    const writtenAt = Date.parse(timestamp);
    if (replacedAt - writtenAt >= settledMs && !tags.includes("mw-reverted"))
      return { title: page.title, revision: revid };
    replacedAt = writtenAt;
  }
}

const parsedArticle = z.object({ parse: z.object({ text: z.string().max(2_000_000) }) });
const maxIntroduction = 480;
const minIntroduction = 40;
/** The first sentence may be longer than an introduction of several sentences. */
const maxSentence = 2 * maxIntroduction;
const hiddenParts =
  "sup,style,script,table,.reference,.noprint,.mw-editsection,.IPA,.ext-phonos,.geo-nondefault,[role=note]," +
  "[style*='display:none'],[style*='display: none']";

/**
 * A full stop after one of these belongs to an abbreviation. A single letter stands for "U.S.", "u. a." or "г.",
 * but "1980s." and "90-х." can end a sentence.
 */
const abbreviation = /(?<![\p{L}\d][-'’]?)(?:\p{L}|Dr|St|Mr|Mrs|Jr|No|vs|bzw|ca|им)\.\s*$/u;
/** The day of a date and other ordinal numbers. A place in the charts can end a sentence. */
const germanOrdinal = /(?<!\d|Platz )\d{1,2}\.\s*$/;

/**
 * Intl.Segmenter alone also ends a sentence within "Dr. Feelgood", "24. November" or "Panic! at the Disco".
 * A sentence that no introduction can hold is the last one and can be incomplete, so a long article costs little.
 */
function* sentences(text: string, language: Language) {
  let sentence = "";
  const segments = new Intl.Segmenter(language, { granularity: "sentence" }).segment(text);
  for (const { segment } of segments) {
    const continues =
      !/\s$/.test(sentence) ||
      /^[(\p{Ll}]/u.test(segment) ||
      abbreviation.test(sentence) ||
      (language === "de" && germanOrdinal.test(sentence)) ||
      sentence.split("(").length > sentence.split(")").length;
    if (!continues) {
      yield sentence;
      sentence = "";
    }
    sentence += segment;
    if (sentence.trim().length > maxSentence) break;
  }
  yield sentence;
}

/** The first complete sentences of an article as plain text, or null if they are too short to be useful. */
export function introduction(answer: unknown, language: Language) {
  const html = load(parsedArticle.parse(answer).parse.text);
  html(hiddenParts).remove();
  const text = html(".mw-parser-output > p")
    .toArray()
    .map((paragraph) => html(paragraph).text())
    .join(" ")
    .replace(/\[[^\]]{0,40}\]/g, "")
    // What is left of a bracket after its sound file or pronunciation was removed.
    .replace(/\(\s*(?:[;,:/–—-]\s*)+/g, "(")
    .replace(/(?<=\()[\p{L} ]+:(?=\s*[;,)])[\s;,]*/gu, "")
    .replace(/(?:\s*[;,:/–—-])+\s*\)/g, ")")
    .replace(/\s*\(\s*\)/g, "")
    .replace(/\s+/g, " ")
    .replace(/\s+([,.;:!?])/g, "$1")
    .trim();
  let result = "";
  for (const sentence of sentences(text, language)) {
    if (result && (result + sentence).trim().length > maxIntroduction) break;
    result += sentence;
  }
  result = result.trim();
  const complete = /[.!?…]["»“”)]?$/u.test(result);
  return complete && result.length >= minIntroduction && result.length <= maxSentence
    ? result
    : null;
}

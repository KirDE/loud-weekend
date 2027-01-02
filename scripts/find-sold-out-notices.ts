import { pathToFileURL } from "node:url";
import { load } from "cheerio";
import { closeDatabase, database } from "../lib/database.ts";
import { decodeRecipeCapturePayload } from "../lib/ingestion/recipes/capture-store.ts";
import { readSealedRecipeManifest } from "../lib/ingestion/recipes/sealed-replay.ts";

/** "Sold out" and its relatives without accents, in the languages of the official pages. */
const soldOut = new RegExp(
  "\\b(?:sold out|ausverkauft|vergriffen|complets?|epuisee?s|guichets fermes|agotad[oa]s?|esaurit[aeio]|" +
    "uitverkocht|wyprzedan[aey]|loppuunmyy\\w*|slutsal[dt]a?|utsal[dt]a?|utsolgte?|udsolgte?|vyprodan\\w*|" +
    "esgotad[oa]s?)\\b",
  "u",
);
/** Words for every ticket or for the festival itself. Without them a notice is mostly about one ticket type. */
const wholeFestival = new RegExp(
  "\\b(?:all|alle|tous|toutes|tod[oa]s|tutt[ie]|wszystkie|kaikki|alla|vsechny|festival\\w*|festivaali\\w*)\\b",
  "u",
);

const blocks =
  "address,article,aside,blockquote,dd,div,dt,figcaption,footer,h1,h2,h3,h4,h5,h6,header,li,main,nav,p,section,td,th";

/** The sentences of a page that seem to say that the whole festival is sold out. */
export function soldOutSentences(html: string) {
  const page = load(html);
  page("script, style, template, noscript, [hidden]").remove();
  // A line break in the source is only a space on the page.
  for (const node of page("body, body *").contents())
    if (node.type === "text") node.data = node.data.replace(/\s+/gu, " ");
  page("br").replaceWith("\n");
  page(blocks).prepend("\n").append("\n");
  const sentences = page("body")
    .text()
    .split(/\n|(?<=[.!?])\s+/u)
    .map((sentence) => sentence.replace(/\s+/gu, " ").trim());
  return [...new Set(sentences)].filter((sentence) => {
    const words = sentence.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
    return soldOut.test(words) && wholeFestival.test(words);
  });
}

/** Sentences against the tickets that the catalogue shows on sale, from the last stored pages. Changes nothing. */
export async function findSoldOutNotices() {
  const { FestivalSource, ImporterRecipeCaptureRun } = database.orm.public;
  const sources = await FestivalSource.where({ enabled: true })
    .where((source) =>
      source.edition.some((edition) => edition.ticketStatus.in(["AVAILABLE", "LOW"])),
    )
    .orderBy((source) => source.festivalSlug.asc())
    .select("id", "festivalSlug", "editionYear")
    .all();
  const notices = [];
  const withoutPages = [];
  for (const { id, festivalSlug, editionYear } of sources) {
    const run = await ImporterRecipeCaptureRun.where({ sourceId: id })
      .where((capture) => capture.bodies.some())
      .orderBy((capture) => capture.recordedAt.desc())
      .include("bodies")
      .first();
    const manifest = run && readSealedRecipeManifest(run.manifest, run.manifestSha256);
    const payload = manifest && decodeRecipeCapturePayload(manifest, run.bodies);
    if (!payload) withoutPages.push(festivalSlug);
    for (const { url, body, format } of payload?.captures ?? [])
      for (const sentence of format === "html" ? soldOutSentences(body) : [])
        notices.push({ festivalSlug, editionYear, url, sentence: sentence.slice(0, 300) });
  }
  return { checked: sources.length, withoutPages, notices };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(await findSoldOutNotices(), null, 2));
  } finally {
    await closeDatabase();
  }
}

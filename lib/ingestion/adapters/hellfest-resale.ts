import { createHash } from "node:crypto";
import { load } from "cheerio";

export const HELLFEST_RESALE_OFFICE = "https://tickets.hellfest.fr/en/index.html";
const officeCanonical = "https://tickets.hellfest.fr/en/";
export const HELLFEST_RESALE_PAGE = "https://tickets.hellfest.fr/en/resale.html";
const maxBytes = 2_000_000;
type Document = { html: string; finalUrl: string; status: number };

function exactDocument(response: Document, finalUrl: string, canonical: string, title: string) {
  if (
    response.status !== 200 ||
    response.finalUrl !== finalUrl ||
    Buffer.byteLength(response.html) > maxBytes
  )
    return null;
  const $ = load(response.html);
  const links = $("head link[rel='canonical']");
  const titles = $("head title");
  if (
    $("base[href]").length !== 0 ||
    links.length !== 1 ||
    links.attr("href") !== canonical ||
    titles.length !== 1 ||
    titles.text().trim() !== title
  )
    return null;
  $("script,style,template,noscript,[hidden],[inert],[aria-hidden='true']").remove();
  $("[style]").each((_, el) => {
    if (/display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)/i.test($(el).attr("style") ?? ""))
      $(el).remove();
  });
  return $;
}

export function hellfestResaleDestination(office: Document, year: number) {
  if (!Number.isInteger(year) || year < 2000 || year > 2100) return null;
  const $ = exactDocument(
    office,
    HELLFEST_RESALE_OFFICE,
    officeCanonical,
    `Hellfest ${year} | Official ticket office`,
  );
  if (!$) return null;
  const links = $("a.vente[href]")
    .toArray()
    .filter((el) => {
      const href = $(el).attr("href");
      return href === "./resale.html" || href === HELLFEST_RESALE_PAGE;
    });
  return links.length === 1 ? HELLFEST_RESALE_PAGE : null;
}

/** A link to the ordinary festival's official resale information, not a seller/inventory offer. */
export function extractHellfestResaleEvidence(input: {
  office: Document;
  resale: Document;
  editionYear: number;
  observedAt: string;
}) {
  const { editionYear, observedAt } = input;
  if (!hellfestResaleDestination(input.office, editionYear)) return null;
  const timestamp = new Date(observedAt);
  if (!Number.isFinite(timestamp.getTime()) || timestamp.toISOString() !== observedAt) return null;
  const resale = exactDocument(
    input.resale,
    HELLFEST_RESALE_PAGE,
    HELLFEST_RESALE_PAGE,
    `Official resale | Hellfest ${editionYear}`,
  );
  if (!resale || resale("h1").length !== 1 || resale("h1").text().trim() !== "Official resale")
    return null;
  const sha256 = (document: Document) => createHash("sha256").update(document.html).digest("hex");
  return {
    url: HELLFEST_RESALE_PAGE,
    sourceUrl: HELLFEST_RESALE_OFFICE,
    observedAt,
    officeHash: sha256(input.office),
    pageHash: sha256(input.resale),
  };
}

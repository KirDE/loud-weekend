import { load, type CheerioAPI } from "cheerio";
import { hiddenHtmlEvidence, normalizeRecipeText } from "../recipes/html-evidence.ts";
import type { diagnoseRecipeReplay } from "../recipes/replay.ts";
import { sha256Text, type Capture } from "../recipes/capture.ts";
import type { RecipeObservation } from "../recipe-observations.ts";
import type { FestivalSource } from "../types.ts";
import { MAX_DOCUMENT_BYTES, MAX_FIELD_VALUES } from "../recipes/schema.ts";
import { novarockLineupUrl, novarockTicketsUrl, usesNovarockDocuments } from "./novarock.ts";

export type NovarockEvidenceSource = Pick<FestivalSource, "editionYear" | "enabled" | "headers"> &
  Parameters<typeof usesNovarockDocuments>[0];

type Selection = ReturnType<CheerioAPI>;
const text = (element: Selection) => normalizeRecipeText(element.text());

function visible($: CheerioAPI, elements: Selection) {
  return elements
    .add(elements.parents())
    .toArray()
    .every((node) => !hiddenHtmlEvidence($(node).attr() ?? {}));
}

function openSavedHtml(body: string) {
  const $ = load(body);
  $("script, style, noscript, template").remove();
  return $;
}

type TicketEvidence =
  | { status: "unproven"; reason: "product" | "offer" | "visibility" | "conflict" | "stock" }
  | ({
      product: string;
      offer: "Festivalpass";
      location: { section: string; valueLocation: string; editionLocation: string };
    } & (
      | { status: "available"; purchaseUrl: string; price: string; currency: "EUR" }
      | { status: "sold_out"; notice: "Sold Out!" }
    ));

function trustedVendor(url: string, year: number) {
  try {
    const target = new URL(url);
    return (
      target.origin === "https://www.oeticket.com" &&
      !target.username &&
      !target.password &&
      new RegExp(`^/noapp/event/nova-rock-${year}-[a-z0-9-]+/$`, "i").test(target.pathname)
    );
  } catch {
    return false;
  }
}

const lineupHeading =
  ".lineupArchive__header > .layoutBlock__content > .lineup__headerContent > h1";
const ticketHeading = "h3.ticketCard__title";

function ordinaryPassHeading($: CheerioAPI, year: number) {
  const main = $("main");
  if (
    main.length !== 1 ||
    $('link[rel="canonical"]').length !== 1 ||
    $('link[rel="canonical"]').attr("href") !== novarockTicketsUrl
  )
    return null;
  const title = main
    .find(ticketHeading)
    .filter((_, node) => /^Festivalpass \d{4}$/.test(text($(node))));
  if (title.length !== 1 || text(title) !== `Festivalpass ${year}`) return null;
  const content = title.parent(".ticketCard__content");
  const card = content.parent("li.ticketCard");
  if (card.length !== 1 || card.find(".ticketCard__title").length !== 1) return null;
  const section = `main li.ticketCard[${main.find("li.ticketCard").index(card[0])}]`;
  return { title, content, card, section };
}

export function readNovarockEditionProof(source: NovarockEvidenceSource, capture: Capture) {
  return usesNovarockDocuments(source)
    ? readNovarockDocumentEdition(source.editionYear, capture)
    : null;
}

/** Fixed edition proof: no configurable selectors or arbitrary year extraction. */
export function readNovarockDocumentEdition(year: number, capture: Capture) {
  if (
    capture.format !== "html" ||
    !capture.body.isWellFormed() ||
    Buffer.byteLength(capture.body) > MAX_DOCUMENT_BYTES ||
    (capture.url !== novarockLineupUrl && capture.url !== novarockTicketsUrl)
  )
    return null;
  const $ = openSavedHtml(capture.body);
  const scope = $(".lineupArchive");
  const pass = capture.url === novarockTicketsUrl ? ordinaryPassHeading($, year) : null;
  const heading =
    capture.url === novarockLineupUrl && scope.length === 1
      ? scope.find(lineupHeading)
      : pass?.title;
  if (
    !heading ||
    heading.length !== 1 ||
    text(heading) !== (pass ? `Festivalpass ${year}` : `Line-Up ${year}`) ||
    !visible($, heading.add(heading.find("*")))
  )
    return null;
  return {
    contract: "novarock-edition-v1" as const,
    year,
    url: capture.url,
    documentSha256: sha256Text(capture.body),
    location: pass ? `${pass.section} ${ticketHeading}` : `.lineupArchive ${lineupHeading}`,
  };
}

/** Stock reader independent of the legacy tokenizer. Never writes catalogue data. */
function readNovarockRecipeStock(body: string, year: number): TicketEvidence {
  const $ = openSavedHtml(body);
  const heading = ordinaryPassHeading($, year);
  if (!heading) return { status: "unproven", reason: "product" };
  const { title, content, card, section } = heading;
  const product = text(title);
  const offers = content.children("ul.ticketCard__offers");
  const ordinaryTitles = card
    .find("h4.ticketCard__offerTitle")
    .filter((_, node) => text($(node)) === "Festivalpass");
  const offer = ordinaryTitles.parent("li.ticketCard__offer");
  if (
    offers.length !== 1 ||
    ordinaryTitles.length !== 1 ||
    offer.length !== 1 ||
    offer.parent()[0] !== offers[0] ||
    offer.find(".ticketCard__offerTitle").length !== 1
  )
    return { status: "unproven", reason: "offer" };
  if (!visible($, title.add(title.find("*")).add(offer).add(offer.find("*"))))
    return { status: "unproven", reason: "visibility" };

  const available = offer.hasClass("is:available");
  const soldOut = offer.hasClass("is:sold_out");
  const links = offer.find("a");
  const notices = offer.find(".ticketCard__offerInfoNotice");
  if ((available && soldOut) || (soldOut && links.length) || (available && notices.length))
    return { status: "unproven", reason: "conflict" };
  // Indexes are zero-based in the main card list and then within the chosen card.
  const location = {
    section,
    editionLocation: `${section} h3.ticketCard__title`,
    valueLocation: `${section} li.ticketCard__offer[${card.find("li.ticketCard__offer").index(offer[0])}]`,
  };
  const scope = { product, offer: "Festivalpass" as const, location };
  if (soldOut && notices.length === 1 && text(notices) === "Sold Out!")
    return { ...scope, status: "sold_out", notice: "Sold Out!" };
  const price = offer.find(".ticketCard__offerInfoPrice");
  const value = text(price.children("strong"));
  const purchaseUrl = links.attr("href") ?? "";
  if (
    available &&
    price.length === 1 &&
    price.children("strong").length === 1 &&
    price.children("i").length === 1 &&
    text(price.children("i")) === "EUR" &&
    /^\d+(?:[.,]\d{2})?$/.test(value) &&
    Number(value.replace(",", ".")) > 0 &&
    links.length === 1 &&
    text(links) === "Jetzt kaufen" &&
    trustedVendor(purchaseUrl, year)
  )
    return { ...scope, status: "available", price: value, currency: "EUR", purchaseUrl };
  return { status: "unproven", reason: "stock" };
}

/**
 * Sealed evidence contract: use only the collected official ticket response for this
 * source and edition. The receipt must come from verified replay, not reviewer input.
 */
export function observeNovarockSealedStock(
  source: NovarockEvidenceSource,
  editionYear: number,
  capture: Capture,
  receipt: { url: string; observedAt: string; documentSha256: string; stepId: string },
) {
  if (
    !source.enabled ||
    source.headers ||
    !usesNovarockDocuments(source) ||
    source.editionYear !== editionYear ||
    capture.format !== "html" ||
    capture.url !== novarockTicketsUrl ||
    receipt.url !== capture.url ||
    receipt.observedAt !== capture.observedAt ||
    !capture.body.isWellFormed() ||
    Buffer.byteLength(capture.body) > MAX_DOCUMENT_BYTES ||
    receipt.documentSha256 !== sha256Text(capture.body)
  ) {
    return null;
  }
  const parsed = readNovarockRecipeStock(capture.body, editionYear);
  const stock = { ...parsed, editionYear, evidence: receipt };
  if (parsed.status === "unproven") return { stock, claim: null };
  const claim: Extract<RecipeObservation, { kind: "productStock" }> = {
    kind: "productStock",
    value: {
      namespace: source.festivalSlug,
      productId: `festivalpass-${editionYear}`,
      scope: "ordinaryAdmission",
      stock: parsed.status === "sold_out" ? "soldOut" : "available",
    },
    evidence: {
      ...parsed.location,
      stepId: receipt.stepId,
      observedYears: [editionYear],
      rawValue: parsed.status === "sold_out" ? parsed.notice : `${parsed.price} ${parsed.currency}`,
    },
  };
  return { stock, claim };
}

/** Require the exact required companion from the sealed discovery graph. */
function requiredCompanion(
  source: NovarockEvidenceSource,
  preview: ReturnType<typeof diagnoseRecipeReplay>,
) {
  if (!preview.requiredCollectionComplete || preview.documents[0]?.url !== source.url) return null;
  const entry = preview.documents[0];
  const steps = preview.steps.filter(
    (step) => step.outcome === "collected" && step.evidence.url === novarockTicketsUrl,
  );
  const [step] = steps;
  if (
    steps.length !== 1 ||
    step.outcome !== "collected" ||
    !step.required ||
    step.discovery?.parentStepId !== entry.stepId ||
    step.discovery.parentDocumentSha256 !== entry.documentSha256 ||
    step.discovery.targetUrl !== novarockTicketsUrl
  ) {
    return null;
  }
  return { entry, ticket: step.evidence, discovery: step.discovery };
}

export function observeNovarockCollectedStock(
  source: NovarockEvidenceSource,
  preview: ReturnType<typeof diagnoseRecipeReplay>,
  captures: readonly Capture[],
) {
  const match = requiredCompanion(source, preview);
  if (!match) return null;
  const ticketCaptures = captures.filter(({ url }) => url === novarockTicketsUrl);
  return ticketCaptures.length === 1
    ? observeNovarockSealedStock(source, preview.editionYear, ticketCaptures[0], match.ticket)
    : null;
}

/** Recompute fixed proof only from the two exact collected documents. */
export function proveNovarockCollectedEdition(
  source: NovarockEvidenceSource,
  preview: ReturnType<typeof diagnoseRecipeReplay>,
  captures: readonly Capture[],
) {
  const match = requiredCompanion(source, preview);
  if (!match || source.editionYear !== preview.editionYear) return null;
  const prove = (receipt: typeof match.entry) => {
    const matches = captures.filter(({ url }) => url === receipt.url);
    const [capture] = matches;
    if (matches.length !== 1 || capture.observedAt !== receipt.observedAt) return null;
    const proof = readNovarockEditionProof(source, capture);
    return proof?.documentSha256 === receipt.documentSha256 ? proof : null;
  };
  const entry = prove(match.entry);
  const ticket = prove(match.ticket);
  return entry && ticket ? { entry, ticket, discovery: match.discovery } : null;
}

export function readNovarockRecipeBilling(body: string, labels: readonly string[]) {
  const $ = openSavedHtml(body);
  const cards = $(".lineupArchive__content > div > ul.eventCollection__items > li.artistCard");
  if (!cards.length || cards.length > MAX_FIELD_VALUES || cards.length !== labels.length)
    return null;
  const claims = cards.toArray().map((node, matchIndex) => {
    const card = $(node);
    const roles = (card.attr("class") ?? "")
      .split(/\s+/)
      .filter((token) => token.startsWith("artistCollection__artist--"));
    const title = card
      .children("a")
      .children(".artistCard__content")
      .children("h2.artistCard__title");
    const label = labels[matchIndex];
    if (roles.length !== 1 || title.length !== 1 || text(title) !== label || !visible($, title))
      return null;
    const billing: "headliner" | "support" | null =
      roles[0] === "artistCollection__artist--headliner"
        ? "headliner"
        : roles[0] === "artistCollection__artist--support"
          ? "support"
          : null;
    return billing && { label, billing, matchIndex };
  });
  return claims.every((claim) => claim !== null) ? claims : null;
}

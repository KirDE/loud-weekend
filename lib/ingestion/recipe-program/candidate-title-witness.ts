import type { AnyNode } from "domhandler";
import { z } from "zod";
import { admissionEnabled, admissionVisible, htmlChildren } from "../recipes/admission-evidence.ts";
import type { RecipeCatalogueContext } from "../recipes/catalogue-context.ts";
import { readClosedDateStatement } from "../recipes/date-range-evidence.ts";
import { isInside, loadPage } from "../recipes/page-branches.ts";
import { readVisibleLineupText } from "../recipes/scoped-lineup-links.ts";
import type { FestivalCandidate } from "../types.ts";
import {
  hasConsistentDateHeadings,
  hasCurrentLineupEdition,
  nonCreditMarkup,
  readLineupRegion,
} from "./candidate-edition-witness.ts";
import { programEvidenceLocator } from "./evidence.ts";
import type { RecipeProgramDocument } from "./protocol.ts";

const marker = programEvidenceLocator.refine((value) => !value.includes(" > "));
const MAX_CARDS = 300;
const MAX_TITLE_LENGTH = 250;
const text = (value: string | undefined) => value?.normalize("NFC").replace(/\s+/gu, " ").trim();
const fold = (value: string | undefined) => text(value)?.toLowerCase();

export const catalogueTitleAuthority = z.strictObject({
  format: z.literal("englishMonthDayChain"),
  template: z
    .string()
    .min(1)
    .max(200)
    .regex(/^[^{}\p{Cc}<>]+\{year\}[^{}\p{Cc}<>]+\{range\}[^{}\p{Cc}<>]*$/u),
  lineup: z.strictObject({
    scopeMarker: marker,
    cardMarker: marker,
    nameAttribute: z.string().regex(/^data-[a-z][a-z0-9-]{0,62}$/),
    label: programEvidenceLocator,
    artistLink: programEvidenceLocator,
    artistPathPrefix: z
      .string()
      .max(120)
      .regex(/^\/(?:[A-Za-z0-9_-]+\/)+$/),
    minimumCards: z.int().min(1).max(MAX_CARDS),
  }),
});

export const catalogueTitleProof = z.strictObject({
  document: z.literal("entry"),
  kind: z.literal("catalogueTitle"),
  scope: marker,
});

/** Match the independently approved title and official individual cards against the claimed full roster. */
export function readCatalogueTitleWitness(
  document: RecipeProgramDocument,
  candidate: FestivalCandidate,
  rule: z.infer<typeof catalogueTitleAuthority>,
  proof: z.infer<typeof catalogueTitleProof>,
  baseline?: RecipeCatalogueContext | null,
) {
  const { lineup } = candidate;
  if (
    !lineup ||
    candidate.artistListMode ||
    candidate.lineupScope ||
    lineup.length < rule.lineup.minimumCards ||
    lineup.length > MAX_CARDS ||
    proof.scope !== rule.lineup.scopeMarker ||
    (baseline?.version !== 4 && baseline?.version !== 5)
  )
    return;

  const html = loadPage(document.body);
  const canonical = html('link[rel~="canonical" i]');
  const titles = html("title");
  if (
    html("base[href]").length ||
    canonical.length !== 1 ||
    !canonical.parent().is("head") ||
    canonical.attr("href") !== document.url ||
    titles.length !== 1 ||
    !titles.parent().is("head") ||
    !admissionVisible(html, titles)
  )
    return;
  const title = text(titles.text());
  const interval =
    title && title.length <= MAX_TITLE_LENGTH && readClosedDateStatement(title, rule);
  if (
    !interval ||
    interval.year !== baseline.year ||
    interval.startDate !== baseline.startDate ||
    interval.endDate !== baseline.endDate ||
    !hasConsistentDateHeadings(html, interval, (value) => readClosedDateStatement(value, rule))
  )
    return;

  const { cardMarker, label, nameAttribute, artistLink, artistPathPrefix } = rule.lineup;
  const region = readLineupRegion(html, proof.scope);
  if (!region) return;
  const cards = region.find(cardMarker);
  const named = region.find("[" + nameAttribute + "]");
  if (cards.length !== lineup.length || named.length !== cards.length) return;
  const paths = new Set<string>();
  const names = new Set<string>();
  const credits = new Set<AnyNode>();
  for (const [index, node] of cards.toArray().entries()) {
    const card = html(node);
    if (node !== named.get(index) || card.parent().get(0) !== region.get(0)) return;
    const labelNode = htmlChildren(card, label);
    const credit = readVisibleLineupText(html, labelNode);
    const link = htmlChildren(card, artistLink);
    if (
      !credit ||
      credit.length > 100 ||
      /[\p{Cc}<>]/u.test(credit) ||
      isInside(html, labelNode, nonCreditMarkup) ||
      labelNode.find(nonCreditMarkup).length ||
      labelNode.attr("aria-labelledby") !== undefined ||
      (labelNode.attr("aria-label") !== undefined &&
        text(labelNode.attr("aria-label")) !== credit) ||
      link.length !== 1 ||
      !link.is("a[href][title]") ||
      isInside(html, link, nonCreditMarkup) ||
      !admissionVisible(html, link) ||
      !admissionEnabled(html, link) ||
      fold(card.attr(nameAttribute)) !== fold(credit) ||
      text(link.attr("title")) !== credit ||
      text(lineup[index]) !== credit
    )
      return;
    const path = link.attr("href")!;
    const key = fold(credit)!;
    if (
      !path.startsWith(artistPathPrefix) ||
      !/^[a-z0-9-]+\/$/.test(path.slice(artistPathPrefix.length)) ||
      paths.has(path) ||
      names.has(key)
    )
      return;
    paths.add(path);
    names.add(key);
    credits.add(labelNode.get(0)!);
    credits.add(link.get(0)!);
  }
  if (!hasCurrentLineupEdition(html, region, credits, baseline.year)) return;
  const { startDate, endDate } = interval;
  return { interval: { startDate, endDate }, excerpt: [title, ...lineup].join(" | ") };
}

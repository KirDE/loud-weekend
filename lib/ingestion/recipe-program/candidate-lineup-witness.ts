import { contains, type CheerioAPI } from "cheerio";
import type { AnyNode } from "domhandler";
import { z } from "zod";
import { validateGenericLineup } from "../lineup-quality.ts";
import { renderedTicketText } from "../rendered-ticket-text.ts";
import { admissionVisible } from "../recipes/admission-evidence.ts";
import { everyBranch, isInside } from "../recipes/page-branches.ts";
import { readVisibleLineupText } from "../recipes/scoped-lineup-links.ts";
import {
  hasCurrentLineupEdition,
  nonCreditMarkup,
  readLineupRegion,
} from "./candidate-edition-witness.ts";
import { programEvidenceLocator } from "./evidence.ts";

type Selection = ReturnType<CheerioAPI>;
const channel = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("dataAttribute"),
    attribute: z.string().regex(/^data-[a-z][a-z0-9-]{0,62}$/),
  }),
  z.strictObject({ kind: z.literal("performerText") }),
]);
export const separateLineupAuthority = z.strictObject({
  scopeMarker: programEvidenceLocator.refine((value) => !value.includes(" > ")),
  channels: z
    .array(channel)
    .min(1)
    .max(2)
    .refine((channels) => new Set(channels.map(({ kind }) => kind)).size === channels.length),
});

export function readSeparateLineupWitness(
  html: CheerioAPI,
  dateScope: Selection,
  authority: z.infer<typeof separateLineupAuthority>,
  editionYear: number,
  maximumElements: number,
) {
  const region = readLineupRegion(html, authority.scopeMarker);
  if (!region) return;
  const scopeNode = dateScope.get(0)!;
  const regionNode = region.get(0);
  if (
    !regionNode ||
    region.closest("main").get(0) !== dateScope.closest("main").get(0) ||
    regionNode === scopeNode ||
    contains(regionNode, scopeNode) ||
    contains(scopeNode, regionNode) ||
    region.find("*").length > maximumElements
  )
    return;

  const witnesses = authority.channels.flatMap((rule) => {
    const selector =
      rule.kind === "dataAttribute" ? "[" + rule.attribute + "]" : '[itemprop="performer"]';
    return region
      .find(selector)
      .add(region.filter(selector))
      .toArray()
      .map((node) => ({ rule, node }));
  });
  const marks = new Set<AnyNode>(witnesses.map(({ node }) => node));
  if (
    marks.size !== witnesses.length ||
    marks.has(regionNode) ||
    !hasCurrentLineupEdition(html, region, marks, editionYear)
  )
    return;
  const names: string[] = [];
  const outsideMarks = new WeakMap<AnyNode, boolean>();
  for (const { rule, node } of witnesses) {
    const item = html(node);
    if (
      !admissionVisible(html, item) ||
      isInside(html, item, nonCreditMarkup) ||
      item.find(nonCreditMarkup).length ||
      !everyBranch(item.parent(), outsideMarks, (parent) => !marks.has(parent))
    )
      return;
    const rendered = readVisibleLineupText(html, item, renderedTicketText);
    if (rendered === undefined) return;
    const value = rule.kind === "dataAttribute" ? item.attr(rule.attribute) : rendered;
    const aria = item.attr("aria-label")?.normalize("NFC").replace(/\s+/gu, " ").trim();
    if (
      rule.kind === "performerText" &&
      (item.attr("aria-labelledby") !== undefined || (aria !== undefined && aria !== rendered))
    )
      return;
    const visual =
      rendered ||
      (rule.kind === "dataAttribute" &&
        item
          .find("img[src]")
          .add(item.filter("img[src]"))
          .toArray()
          .some((image) => Boolean(html(image).attr("src")?.trim())));
    if (!value || !visual || /[\p{Cc}<>]/u.test(value)) return;
    names.push(value);
  }
  const checked = validateGenericLineup(names);
  if (!checked.warnings.length && checked.names.length === names.length) return checked.names;
}

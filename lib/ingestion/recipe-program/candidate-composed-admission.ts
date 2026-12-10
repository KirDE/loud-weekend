import type { CheerioAPI } from "cheerio";
import { z } from "zod";
import { admissionEnabled, admissionVisible } from "../recipes/admission-evidence.ts";
import { renderedTicketText } from "../rendered-ticket-text.ts";
import {
  forEdition,
  editionTemplate,
  normalizedText,
  usableEditorialBranch,
  witnessText,
} from "./candidate-composed-lineup.ts";
import {
  copyVisibleDescendants,
  hasCurrentEditionMarkers,
  MAX_SCOPED_EVIDENCE_ELEMENTS,
} from "./candidate-edition-witness.ts";
import { programEvidenceLocator } from "./evidence.ts";

const label = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[^\p{Cc}<>]+$/u);
const locator = programEvidenceLocator;
const labeled = z.strictObject({ selector: locator, text: label });
const sellerUrl = z
  .string()
  .max(2048)
  .refine((value) => {
    const parsed = URL.parse(value);
    return (
      parsed?.protocol === "https:" &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash &&
      parsed.href === value
    );
  });

export const ordinaryPageAuthority = z.strictObject({
  role: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  section: locator,
  title: z.strictObject({ selector: locator, text: editionTemplate }),
  lead: z
    .strictObject({ selector: locator, available: editionTemplate, soldOut: editionTemplate })
    .refine(({ available, soldOut }) => available !== soldOut),
  cards: locator,
  productGroup: z.strictObject({ selector: locator, label: labeled }),
  soldOutCardText: z
    .array(label.max(64))
    .min(1)
    .max(8)
    .refine((texts) => texts.every((text) => /[\p{L}\p{N}]/u.test(text))),
  product: labeled,
  duration: labeled,
  seller: z.strictObject({
    checkoutScope: locator,
    selector: locator,
    url: sellerUrl,
    text: label,
  }),
});

const words = (value: string) =>
  normalizedText(value)
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu)
    ?.join(" ") ?? "";

type Selection = ReturnType<CheerioAPI>;

function visibleInEdition(html: CheerioAPI, selected: Selection, year: number) {
  return (
    admissionVisible(html, selected) &&
    hasCurrentEditionMarkers(html, selected.add(selected.parentsUntil("html")), year)
  );
}

function currentProductText(html: CheerioAPI, selected: Selection, year: number) {
  if (
    selected.length !== 1 ||
    selected.find("*").length > MAX_SCOPED_EVIDENCE_ELEMENTS ||
    !visibleInEdition(html, selected, year)
  )
    return;
  const visible = copyVisibleDescendants(html, selected);
  visible
    .find("*")
    .filter((_, node) => !hasCurrentEditionMarkers(html, html(node), year))
    .remove();
  return normalizedText(renderedTicketText(visible));
}

function sellerText(html: CheerioAPI, selected: ReturnType<CheerioAPI>) {
  const hidden = selected.find("*").filter((_, node) => !admissionVisible(html, html(node)));
  if (hidden.text().trim() || hidden.is("img[alt],[aria-label],[title]")) return;
  return normalizedText(selected.text());
}

/** Prove navigation from the exact dated page, and claim stock only within its full-event product. */
export function readOrdinaryPage(
  html: CheerioAPI,
  documentUrl: string,
  year: number,
  scope: z.infer<typeof ordinaryPageAuthority>,
) {
  const section = html(scope.section);
  if (!usableEditorialBranch(html, section, year)) return;
  const title = section.find(scope.title.selector);
  if (!usableEditorialBranch(html, title, year)) return;
  const heading = witnessText(html, title);
  if (heading !== forEdition(scope.title.text, year)) return;
  const leadBox = section.find(scope.lead.selector);
  const lead = usableEditorialBranch(html, leadBox, year) ? witnessText(html, leadBox) : undefined;
  const cards = section.find(scope.cards);
  if (cards.length > 32) return;
  const ordinary = cards.filter(
    (_, node) =>
      currentProductText(html, html(node).find(scope.product.selector), year) ===
      scope.product.text,
  );
  if (ordinary.length > 1) return;
  const checkedSale = { navigation: heading, stock: undefined };
  if (
    ordinary.length !== 1 ||
    !usableEditorialBranch(html, ordinary, year) ||
    currentProductText(html, ordinary.find(scope.duration.selector), year) !== scope.duration.text
  )
    return checkedSale;
  const ancestors = ordinary.parents().toArray();
  const group = section
    .find(scope.productGroup.selector)
    .filter((_, node) => ancestors.includes(node));
  if (
    !usableEditorialBranch(html, group, year) ||
    group.find(scope.cards).length !== 1 ||
    currentProductText(html, group.find(scope.productGroup.label.selector), year) !==
      scope.productGroup.label.text ||
    group.find("*").length > MAX_SCOPED_EVIDENCE_ELEMENTS
  )
    return checkedSale;
  const checkoutScope = ordinary.find(scope.seller.checkoutScope);
  if (checkoutScope.length !== 1) return checkedSale;
  const controls = checkoutScope.find(scope.seller.selector);
  if (controls.length > 16 || controls.filter("a").length !== controls.length) return;
  const allLinks = group.find("a[href]");
  if (allLinks.length > 32) return;
  const activeLinks = allLinks.filter(
    (_, node) => visibleInEdition(html, html(node), year) && admissionEnabled(html, html(node)),
  );
  const checkouts = activeLinks.filter((_, node) => {
    const link = html(node);
    const destination = URL.parse(link.attr("href")?.trim() ?? "", documentUrl)?.href;
    return destination === scope.seller.url || sellerText(html, link) === scope.seller.text;
  });
  const approved =
    checkouts.length === 1 &&
    checkouts.filter(controls).length === 1 &&
    checkouts.attr("href") === scope.seller.url &&
    sellerText(html, checkouts) === scope.seller.text;
  const cardProof = [heading, lead, scope.product.text, scope.duration.text];
  if (lead === forEdition(scope.lead.soldOut, year)) {
    if (activeLinks.filter(checkoutScope.find("a[href]")).length || checkouts.length) return;
    return {
      navigation: heading,
      stock: { value: "sold_out" as const, excerpt: cardProof.join(" | ") },
    };
  }
  const groupText = currentProductText(html, group, year);
  if (groupText === undefined) return checkedSale;
  const prose = " " + words(groupText) + " ";
  const soldOutCard = scope.soldOutCardText.some((label) =>
    prose.includes(" " + words(label) + " "),
  );
  if (lead === forEdition(scope.lead.available, year) && approved && !soldOutCard) {
    return {
      navigation: heading,
      stock: {
        value: "available" as const,
        excerpt: [...cardProof, scope.seller.text, scope.seller.url].join(" | "),
      },
    };
  }
  return checkedSale;
}

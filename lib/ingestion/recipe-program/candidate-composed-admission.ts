import type { CheerioAPI } from "cheerio";
import { z } from "zod";
import { admissionEnabled, admissionVisible } from "../recipes/admission-evidence.ts";
import {
  forEdition,
  editionTemplate,
  normalizedText,
  usableEditorialBranch,
  witnessText,
} from "./candidate-composed-lineup.ts";
import { hasCurrentEditionMarkers } from "./candidate-edition-witness.ts";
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
  product: labeled,
  duration: labeled,
  seller: z.strictObject({ selector: locator, url: sellerUrl, text: label }),
});

function sellerText(html: CheerioAPI, selected: ReturnType<CheerioAPI>) {
  const hidden = selected.find("*").filter((_, node) => !admissionVisible(html, html(node)));
  if (hidden.text().trim() || hidden.is("img[alt],[aria-label],[title]")) return;
  return normalizedText(selected.text());
}

/** Prove navigation from the exact dated page, and claim stock only within its full-event product. */
export function readOrdinaryPage(
  html: CheerioAPI,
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
    (_, node) => witnessText(html, html(node).find(scope.product.selector)) === scope.product.text,
  );
  if (ordinary.length > 1) return;
  const checkedSale = { navigation: heading, stock: undefined };
  if (
    ordinary.length !== 1 ||
    !usableEditorialBranch(html, ordinary, year) ||
    !hasCurrentEditionMarkers(html, ordinary.add(ordinary.find("*")), year) ||
    witnessText(html, ordinary.find(scope.duration.selector)) !== scope.duration.text
  )
    return checkedSale;
  const controls = ordinary.find(scope.seller.selector);
  if (controls.length > 16 || controls.filter("a").length !== controls.length) return;
  const active = controls.filter(
    (_, node) => admissionVisible(html, html(node)) && admissionEnabled(html, html(node)),
  );
  const named = active.filter((_, node) => sellerText(html, html(node)) === scope.seller.text);
  const approved = named.length === 1 && named.attr("href") === scope.seller.url;
  const cardProof = [heading, lead, scope.product.text, scope.duration.text];
  if (lead === forEdition(scope.lead.soldOut, year)) {
    if (active.length > 0) return;
    return {
      navigation: heading,
      stock: { value: "sold_out" as const, excerpt: cardProof.join(" | ") },
    };
  }
  if (lead === forEdition(scope.lead.available, year) && approved) {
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

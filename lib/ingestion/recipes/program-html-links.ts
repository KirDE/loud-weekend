import { load, type CheerioAPI } from "cheerio";
import { z } from "zod";
import { renderedTicketText } from "../rendered-ticket-text.ts";
import { admissionEnabled, admissionVisible } from "./admission-evidence.ts";
import { captureInput, type Capture } from "./capture.ts";
import { MAX_DOCUMENT_PATH_LENGTH, MAX_DOCUMENT_URL_LENGTH, type RecipeBinding } from "./schema.ts";
import { readVisibleLineupText } from "./scoped-lineup-links.ts";

type HtmlBinding = NonNullable<RecipeBinding["linkedHtml"]>;
type Child = HtmlBinding["children"][number];
type LinkedChild = Exclude<Child, { kind: "requiredDocument" }>;
const roleId = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u);
const childLink = z.discriminatedUnion("outcome", [
  z.strictObject({ role: roleId, outcome: z.literal("absent") }),
  z.strictObject({
    role: roleId,
    outcome: z.literal("approved"),
    url: z.string().max(MAX_DOCUMENT_URL_LENGTH),
  }),
]);
export const programHtmlDiscovery = z.union([
  z.tuple([childLink, childLink]),
  z.tuple([childLink.options[1]]),
]);
export type ProgramHtmlDiscovery = z.infer<typeof programHtmlDiscovery>;

const MAX_LINK_MATCHES = 96;
const MAX_SCOPES = 16;
const editorialMarkup = "section,article,[role=region],[role=article]";
const outsideEditorial =
  "nav,header,footer,aside,[role~=navigation],[role~=banner]," +
  "[role~=contentinfo],[role~=complementary]";
const inactiveMarkup = "textarea,select,dialog:not([open]),details:not([open])";
const label = (text: string) => text.normalize("NFC").replace(/\s+/gu, " ").trim().toLowerCase();

export function matchesProgramHtmlTarget(binding: RecipeBinding, child: Child, url: string) {
  if (url.length > MAX_DOCUMENT_URL_LENGTH) return false;
  const target = URL.parse(url);
  if (
    !target ||
    target.origin !== binding.origin ||
    target.origin + target.pathname !== url ||
    target.pathname.length > MAX_DOCUMENT_PATH_LENGTH
  ) {
    return false;
  }
  if (child.kind !== "firstEditionLink") return target.pathname === child.targetPath;
  return child.pathPrefixes.some((template) => {
    const prefix = template.replace("{year}", String(binding.editionYear));
    return (
      target.pathname.startsWith(prefix) &&
      /^[a-z0-9-]+\/$/u.test(target.pathname.slice(prefix.length))
    );
  });
}

function linkScope(html: CheerioAPI, rule: LinkedChild) {
  if (rule.kind === "pinnedLink") {
    const scope = rule.scope ? html(rule.scope) : html.root();
    if (scope.length === 1 && (!rule.scope || admissionVisible(html, scope))) return scope;
    return;
  }
  const regions = html(rule.scope.selector);
  if (regions.length > MAX_SCOPES) return;
  const matching = regions.filter((_, node) => {
    const region = html(node);
    const heading = region.find(rule.scope.heading);
    const headingText = readVisibleLineupText(html, heading, renderedTicketText);
    return (
      (region.is(editorialMarkup) || region.closest("main,[role=main]").length > 0) &&
      !region.closest(outsideEditorial).length &&
      admissionVisible(html, region) &&
      heading.is("h1,h2,h3,h4,h5,h6,[role=heading]") &&
      !heading.closest(outsideEditorial + "," + inactiveMarkup).length &&
      headingText !== undefined &&
      label(headingText) === label(rule.scope.text)
    );
  });
  if (matching.length === 1) return matching;
}

type Link = ProgramHtmlDiscovery[number];

function discoverChild(
  html: CheerioAPI,
  binding: RecipeBinding,
  rule: LinkedChild,
  parent: Capture,
): Link | undefined {
  const scope = linkScope(html, rule);
  if (!scope) return;
  const selected = scope.find(rule.selector);
  if (selected.length > MAX_LINK_MATCHES) return;
  for (const node of selected.toArray()) {
    const anchor = html(node);
    if (
      !anchor.is("a[href]") ||
      anchor.closest(inactiveMarkup).length > 0 ||
      (rule.kind === "firstEditionLink" && anchor.closest(outsideEditorial).length) ||
      !admissionVisible(html, anchor) ||
      !admissionEnabled(html, anchor)
    )
      continue;
    const href = anchor.attr("href")!;
    if (href.length > MAX_DOCUMENT_URL_LENGTH) continue;
    const target = URL.parse(href, parent.url);
    if (
      !target ||
      (href !== target.href && href !== target.pathname) ||
      !matchesProgramHtmlTarget(binding, rule, target.href)
    )
      continue;
    return { role: rule.role, outcome: "approved", url: target.href };
  }
  return { role: rule.role, outcome: "absent" };
}

/** Keep absence, a proven route, and a parent that cannot authorize discovery distinguishable. */
export function discoverProgramHtmlChildren(binding: RecipeBinding, parent: Capture) {
  const rules = binding.linkedHtml?.children;
  if (
    !rules ||
    parent.format !== "html" ||
    !parent.body.trim() ||
    parent.url !== binding.origin + binding.entryPath ||
    !captureInput.safeParse(parent).success
  )
    return { status: "invalid" as const, role: "entry" };
  const html = load(parent.body);
  if (html("base[href]").length) return { status: "invalid" as const, role: "entry" };
  if (rules.length === 1) {
    const [required] = rules;
    const url = binding.origin + required.targetPath;
    if (url === parent.url || !matchesProgramHtmlTarget(binding, required, url))
      return { status: "invalid" as const, role: required.role };
    const roles: ProgramHtmlDiscovery = [{ role: required.role, outcome: "approved", url }];
    return { status: "proved" as const, roles };
  }
  const first = discoverChild(html, binding, rules[0], parent);
  if (!first) return { status: "invalid" as const, role: rules[0].role };
  const second = discoverChild(html, binding, rules[1], parent);
  if (!second) return { status: "invalid" as const, role: rules[1].role };
  const targets = new Set([parent.url]);
  for (const item of [first, second]) {
    if (item.outcome === "absent") continue;
    if (targets.has(item.url)) return { status: "invalid" as const, role: item.role };
    targets.add(item.url);
  }
  const roles: ProgramHtmlDiscovery = [first, second];
  return { status: "proved" as const, roles };
}

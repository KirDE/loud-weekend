import type { CheerioAPI } from "cheerio";
import { z } from "zod";
import { recipeProgramDeadline, runnerForBinding } from "../recipe-program/runner.ts";
import { renderedTicketText } from "../rendered-ticket-text.ts";
import { registeredFollowRoute } from "../registered-follow-route.mjs";
import { admissionEnabled, admissionVisible } from "./admission-evidence.ts";
import { programPage, type Capture } from "./capture.ts";
import { isInside, loadPage, withLabel } from "./page-branches.ts";
import {
  MAX_DOCUMENT_PATH_LENGTH,
  MAX_DOCUMENT_URL_LENGTH,
  selectedProgramLink,
  type RecipeBinding,
} from "./schema.ts";
import { readVisibleLineupText } from "./scoped-lineup-links.ts";

type HtmlBinding = NonNullable<RecipeBinding["linkedHtml"]>;
type Child = HtmlBinding["children"][number];
type LinkedChild = Exclude<Child, { kind: "requiredDocument" | "followLink" | "selectedLink" }>;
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
  z.tuple([childLink]),
]);
export type ProgramHtmlDiscovery = z.infer<typeof programHtmlDiscovery>;

/** Reconstruct one ordered transport vector from sealed role outcomes. */
export function programHtmlUrls(binding: RecipeBinding, discovery?: ProgramHtmlDiscovery) {
  const children = binding.linkedHtml?.children;
  if (!children || !discovery || discovery.length !== children.length) return;
  const urls = [binding.origin + binding.entryPath];
  for (const [index, rule] of children.entries()) {
    const role = discovery[index];
    if (rule.role !== role.role) return;
    if (role.outcome === "absent") {
      if (rule.kind === "requiredDocument" || rule.kind === "followLink") return;
      continue;
    }
    if (urls.includes(role.url) || !matchesProgramHtmlTarget(binding, rule, role.url)) return;
    urls.push(role.url);
  }
  return urls;
}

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
  if (child.kind === "followLink")
    return (
      target.pathname !== binding.entryPath &&
      !!registeredFollowRoute(child.followLinkPattern, binding.editionYear)?.(target.pathname)
    );
  if (child.kind === "selectedLink")
    return (
      target.pathname !== binding.entryPath &&
      target.pathname.startsWith(child.pathPrefix) &&
      /^[a-zA-Z0-9][a-zA-Z0-9._~-]*\/?$/u.test(target.pathname.slice(child.pathPrefix.length))
    );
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
  const matching = withLabel(
    regions,
    (region) => region.find(rule.scope.heading),
    rule.scope.text,
    (heading) => {
      const headingText = readVisibleLineupText(html, heading, renderedTicketText);
      return (
        headingText !== undefined &&
        label(headingText) === label(rule.scope.text) &&
        heading.is("h1,h2,h3,h4,h5,h6,[role=heading]") &&
        !heading.closest(outsideEditorial + "," + inactiveMarkup).length
      );
    },
  ).filter((_, node) => {
    const region = html(node);
    return (
      (region.is(editorialMarkup) || region.closest("main,[role=main]").length > 0) &&
      !region.closest(outsideEditorial).length &&
      admissionVisible(html, region)
    );
  });
  if (matching.length === 1) return matching;
}

type Link = ProgramHtmlDiscovery[number];

function discoverChild(
  html: CheerioAPI,
  binding: RecipeBinding,
  rule: Exclude<Child, { kind: "requiredDocument" | "selectedLink" }>,
  parent: Capture,
): Link | undefined {
  const scope = rule.kind === "followLink" ? html.root() : linkScope(html, rule);
  if (!scope) return;
  const selected =
    rule.kind === "followLink"
      ? scope.find("a[href]").filter((_, node) => {
          const href = html(node).attr("href")!;
          return (
            href.length <= MAX_DOCUMENT_URL_LENGTH &&
            matchesProgramHtmlTarget(binding, rule, URL.parse(href, parent.url)?.href ?? "")
          );
        })
      : scope.find(rule.selector);
  if (selected.length > MAX_LINK_MATCHES) return;
  for (const node of selected.toArray()) {
    const anchor = html(node);
    if (
      !anchor.is("a[href]") ||
      isInside(html, anchor, inactiveMarkup) ||
      (rule.kind === "firstEditionLink" && isInside(html, anchor, outsideEditorial)) ||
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
export function discoverProgramHtmlChildren(
  binding: RecipeBinding,
  parent: Capture,
  chosen?: string | null,
) {
  const rules = binding.linkedHtml?.children;
  if (
    !rules ||
    parent.format !== "html" ||
    !parent.body.trim() ||
    parent.url !== binding.origin + binding.entryPath ||
    !programPage.safeParse(parent).success
  )
    return { status: "invalid" as const, role: "entry" };
  const html = loadPage(parent.body);
  if (html("base[href]").length) return { status: "invalid" as const, role: "entry" };
  if (rules.length === 1) {
    const [required] = rules;
    if (required.kind === "selectedLink") {
      const { role, scope, selector } = required;
      const invalid = { status: "invalid" as const, role };
      if (chosen === null) {
        if (
          scope &&
          !linkScope(html, {
            kind: "pinnedLink",
            role,
            selector,
            scope,
            targetPath: required.pathPrefix,
          })
        )
          return invalid;
        const roles: ProgramHtmlDiscovery = [{ role, outcome: "absent" }];
        return { status: "proved" as const, roles };
      }
      if (!chosen || !matchesProgramHtmlTarget(binding, required, chosen)) return invalid;
      const link = discoverChild(
        html,
        binding,
        {
          kind: "pinnedLink",
          role,
          scope,
          selector,
          targetPath: new URL(chosen).pathname,
        },
        parent,
      );
      if (link?.outcome !== "approved" || link.url !== chosen) return invalid;
      const roles: ProgramHtmlDiscovery = [link];
      return { status: "proved" as const, roles };
    }
    if (required.kind === "pinnedLink") {
      let link = discoverChild(html, binding, required, parent);
      if (!link) return { status: "invalid" as const, role: required.role };
      if (link.outcome === "absent" && required.acceptSlashlessLink) {
        const short = { ...required, targetPath: required.targetPath.slice(0, -1) };
        const alias = discoverChild(html, binding, short, parent);
        if (alias?.outcome === "approved")
          link = { ...alias, url: binding.origin + required.targetPath };
      }
      const roles: ProgramHtmlDiscovery = [link];
      return { status: "proved" as const, roles };
    }
    if (required.kind === "followLink") {
      const link = discoverChild(html, binding, required, parent);
      if (link?.outcome !== "approved") return { status: "invalid" as const, role: required.role };
      const roles: ProgramHtmlDiscovery = [link];
      return { status: "proved" as const, roles };
    }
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

export async function discoverLiveProgramHtmlChildren(
  binding: RecipeBinding,
  parent: Capture,
  deadline?: number,
) {
  const chooser = selectedProgramLink(binding);
  if (!chooser) return discoverProgramHtmlChildren(binding, parent);
  const invalid = { status: "invalid" as const, role: chooser.role };
  if (
    !programPage.safeParse(parent).success ||
    parent.format !== "html" ||
    parent.url !== binding.origin + binding.entryPath ||
    !parent.body.trim()
  )
    return invalid;
  const result = await runnerForBinding(binding)(
    chooser.discovery,
    {
      editionYear: binding.editionYear,
      documents: [{ ...parent, stepId: "entry" }],
    },
    Math.min(recipeProgramDeadline(), deadline ?? Infinity),
  );
  if (result.status !== "parsed" || Object.keys(result.value).length !== 1) return invalid;
  const { path } = result.value;
  if (path !== null && typeof path !== "string") return invalid;
  return discoverProgramHtmlChildren(binding, parent, path === null ? null : binding.origin + path);
}

/** A ticket page can identify a second, same-origin destination without requesting it. */
export function provesProgramHtmlDestination(binding: RecipeBinding, page: Capture, url: string) {
  const destination = URL.parse(url);
  if (!destination || destination.origin !== binding.origin || destination.href !== url)
    return false;
  if (page.url === url) return true;
  const html = loadPage(page.body);
  if (html("base[href]").length) return false;
  const link = discoverChild(
    html,
    binding,
    {
      kind: "pinnedLink",
      role: "destination",
      selector: "a[href]",
      targetPath: destination.pathname,
    },
    page,
  );
  return link?.outcome === "approved" && link.url === url;
}

export function chainedProgramHtmlTargetPath(binding: RecipeBinding, url: string) {
  const chain = binding.linkedHtmlChain;
  const destination = URL.parse(url);
  if (!chain || !destination || destination.origin + destination.pathname !== url) return;
  const { pathname, origin } = destination;
  if (
    origin !== binding.origin ||
    pathname.length > MAX_DOCUMENT_PATH_LENGTH ||
    pathname === binding.entryPath ||
    pathname === chain.first.targetPath ||
    !pathname.startsWith(chain.second.pathPrefix) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._~-]*\/?$/u.test(pathname.slice(chain.second.pathPrefix.length))
  )
    return;
  return pathname;
}

/** Network transport and replay both require the active anchor in the immediately preceding capture. */
export function provesProgramHtmlChainLink(binding: RecipeBinding, parent: Capture, url: string) {
  const chain = binding.linkedHtmlChain;
  if (
    !chain ||
    parent.format !== "html" ||
    !parent.body.trim() ||
    !programPage.safeParse(parent).success
  )
    return false;
  let rule: LinkedChild;
  if (
    parent.url === binding.origin + binding.entryPath &&
    url === binding.origin + chain.first.targetPath
  ) {
    rule = chain.first;
  } else {
    const targetPath = chainedProgramHtmlTargetPath(binding, url);
    if (!targetPath || parent.url !== binding.origin + chain.first.targetPath) return false;
    const { role, scope, selector } = chain.second;
    rule = { kind: "pinnedLink", role, scope, selector, targetPath };
  }
  const html = loadPage(parent.body);
  if (html("base[href]").length) return false;
  const link = discoverChild(html, binding, rule, parent);
  return link?.outcome === "approved" && link.url === url;
}

/** Immutable, source-specific discovery runs inside the existing sandbox against the exact first hop. */
export async function discoverProgramHtmlChainLink(
  binding: RecipeBinding,
  parent: Capture,
  deadline?: number,
) {
  const chain = binding.linkedHtmlChain;
  if (
    !chain ||
    parent.url !== binding.origin + chain.first.targetPath ||
    parent.format !== "html" ||
    !programPage.safeParse(parent).success
  )
    return;
  const result = await runnerForBinding(binding)(
    chain.second.discovery,
    {
      editionYear: binding.editionYear,
      documents: [{ ...parent, stepId: chain.first.role }],
    },
    Math.min(recipeProgramDeadline(), deadline ?? Infinity),
  );
  if (result.status !== "parsed") return;
  const { path } = result.value;
  if (Object.keys(result.value).length !== 1 || typeof path !== "string") return;
  const url = binding.origin + path;
  if (provesProgramHtmlChainLink(binding, parent, url)) return url;
}

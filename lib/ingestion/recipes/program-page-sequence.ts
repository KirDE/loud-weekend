import type { CheerioAPI } from "cheerio";
import { z } from "zod";
import {
  logoOrderMatches,
  logoProjection,
  pageFormat,
  pageLogo,
  prefixRoutes,
} from "../public-page-route.mjs";
import {
  MAX_SEQUENCE_PAGES,
  SEQUENCE_BODY_BYTES,
  recipeProgramDeadline,
  runnerForBinding,
} from "../recipe-program/runner.ts";
import { admissionEnabled, admissionVisible } from "./admission-evidence.ts";
import { programCaptureInputSchema, programPage, type Capture } from "./capture.ts";
import { inventoryRoute, matchesInventoryDocument } from "./inventory-document.ts";
import { isInside, loadPage } from "./page-branches.ts";
import { MAX_DOCUMENT_PATH_LENGTH, MAX_DOCUMENT_URL_LENGTH, type RecipeBinding } from "./schema.ts";

const page = z.strictObject({
  path: z.string().min(1).max(MAX_DOCUMENT_PATH_LENGTH),
  parent: z.int().nonnegative().lt(MAX_SEQUENCE_PAGES),
});
const pin = page.omit({ path: true }).extend({ url: z.string().max(MAX_DOCUMENT_URL_LENGTH) });
const batch = z.strictObject({ next: z.array(z.union([page, pin])).max(MAX_SEQUENCE_PAGES - 1) });
const inactive = "textarea,select,dialog:not([open]),details:not([open])";

export function sequenceDocuments(captures: readonly Capture[]) {
  return captures.map((capture, index) => ({
    ...capture,
    stepId: index ? "page-" + index : "entry",
  }));
}

/** The single active module script at this selector loads one of the exact targets. */
export function linksModuleScript(html: CheerioAPI, selector: string, targets: readonly string[]) {
  const scripts = html(selector);
  return (
    !html("base[href]").length &&
    scripts.length === 1 &&
    scripts.is('script[type="module"][src]') &&
    !!scripts.closest("head, body").length &&
    !scripts.closest("template, noscript").length &&
    scripts.attr("crossorigin")?.trim().toLowerCase() !== "use-credentials" &&
    targets.includes(scripts.attr("src")!)
  );
}

/** Only the parse tree is reused. Each collector and transport checks its own exact parent. */
export function sequenceTargets(binding: RecipeBinding) {
  let last: { url: string; body: string; html: CheerioAPI } | undefined;
  function document(parent: Capture) {
    const { url, body } = parent;
    if (last?.url !== url || last.body !== body) last = { url, body, html: loadPage(body) };
    return last.html;
  }
  return (parent: Capture, url: string) => sequenceTarget(binding, parent, url, document);
}

function sequenceTarget(
  binding: RecipeBinding,
  parent: Capture,
  url: string,
  document: (parent: Capture) => CheerioAPI,
) {
  const scope = binding.pageSequence;
  if (
    !scope ||
    parent.format !== "html" ||
    !parent.body.trim() ||
    !programPage.safeParse(parent).success
  )
    return;
  const target = URL.parse(url);
  const from = URL.parse(parent.url);
  const entry = parent.url === binding.origin + binding.entryPath;
  const pin = scope.routes.find((route) => "url" in route && route.url === url);
  if (binding.entryFetchPath && url === binding.origin + binding.entryFetchPath) return;
  if (pin && "logo" in pin) {
    if (
      parent.url !== binding.origin + pin.logo.parentPath ||
      (!entry && pageFormat(binding.origin, scope.routes, parent.url) !== "html")
    )
      return;
    const html = document(parent);
    const image = html(pin.logo.selector);
    if (
      !html("base[href]").length &&
      image.length === 1 &&
      image.is("img[src]") &&
      image.attr("src") === url &&
      !image.closest(inactive).length &&
      admissionVisible(html, image) &&
      admissionEnabled(html, image)
    )
      return pin.format;
    return;
  }
  if (pin && "url" in pin) return entry ? pin.format : undefined;
  if (
    !target ||
    !from ||
    from.origin !== binding.origin ||
    (from.origin + from.pathname !== parent.url &&
      !scope.routes.some(
        (route) => "url" in route && route.url === parent.url && route.format === "html",
      )) ||
    target.origin !== binding.origin ||
    url !== binding.origin + target.pathname ||
    target.pathname === binding.entryPath ||
    target.pathname.length > MAX_DOCUMENT_PATH_LENGTH
  )
    return;
  const fixed = scope.routes.find((r) => "path" in r && r.path === target.pathname);
  if (fixed && "path" in fixed) return entry ? fixed.format : undefined;
  const possible = prefixRoutes(scope.routes, target.pathname);
  if (!possible.length) return;
  const html = document(parent);
  if (html("base[href]").length) return;
  for (const rule of possible) {
    if (rule.format === "text") {
      if (linksModuleScript(html, rule.selector, [url, target.pathname])) return rule.format;
      continue;
    }
    const anchors = html(rule.selector);
    if (anchors.length > MAX_SEQUENCE_PAGES) continue;
    for (const node of anchors.toArray()) {
      const anchor = html(node),
        href = anchor.attr("href");
      if (
        (href === url || href === target.pathname) &&
        anchor.is("a[href]") &&
        !isInside(html, anchor, inactive) &&
        admissionVisible(html, anchor) &&
        admissionEnabled(html, anchor)
      )
        return "html";
    }
  }
}

type Request = { url: string; format: Capture["format"]; parent: Capture; remaining: number };
type ReadPage = (request: Request, index: number) => Promise<Capture | undefined>;

export function isJsonDocument(body: string) {
  try {
    const data = JSON.parse(body);
    return data !== null && typeof data === "object";
  } catch {
    return false;
  }
}

/** Discovery decides the next group. Transport and sealed replay share the same order and termination checks. */
export async function collectSequence(
  binding: RecipeBinding,
  entry: Capture,
  read: ReadPage,
  deadline: number,
) {
  const scope = binding.pageSequence;
  if (
    !scope ||
    entry.url !== binding.origin + binding.entryPath ||
    entry.format !== "html" ||
    !entry.body.trim() ||
    !programPage.safeParse(entry).success
  )
    return;
  const captures = [entry];
  const target = sequenceTargets(binding);
  const inventory = inventoryRoute(scope);
  const seen = new Set([entry.url]);
  let remaining = SEQUENCE_BODY_BYTES - Buffer.byteLength(entry.body);
  for (let group = 0; group <= 8; group++) {
    if (performance.now() >= deadline) return;
    const result = await runnerForBinding(binding)(
      scope.discovery,
      { editionYear: binding.editionYear, documents: sequenceDocuments(captures) },
      Math.min(deadline, recipeProgramDeadline()),
    );
    if (result.status !== "parsed") return;
    const parsed = batch.safeParse(result.value);
    if (!parsed.success) return;
    const { next } = parsed.data;
    if (!next.length)
      return (!inventory || seen.has(inventory.url)) &&
        logoOrderMatches(binding.origin, scope.routes, [...seen])
        ? captures
        : undefined;
    // The independently approved public inventory is the last required document.
    if (inventory && seen.has(inventory.url)) return;
    if (group === 8 || captures.length + next.length > scope.maxPages) return;
    const requests = [];
    for (const item of next) {
      const parent = captures[item.parent];
      const url = "url" in item ? item.url : binding.origin + item.path;
      if (url === inventory?.url && (next.length !== 1 || item.parent !== 0 || !("url" in item)))
        return;
      if ("url" in item && !scope.routes.some((route) => "url" in route && route.url === url))
        return;
      const format = parent && target(parent, url);
      if (!format || seen.has(url)) return;
      seen.add(url);
      requests.push({ url, format, parent });
    }
    for (const request of requests) {
      if (remaining <= 0 || performance.now() >= deadline) return;
      const doc = await read({ ...request, remaining }, captures.length);
      const parsed = programCaptureInputSchema.safeParse(doc);
      const logo = pageLogo(scope.routes, request.url);
      if (
        !parsed.success ||
        !parsed.data.body.trim() ||
        parsed.data.url !== request.url ||
        parsed.data.format !== request.format ||
        (logo && parsed.data.body !== logoProjection(request.url, logo.sha256)) ||
        (request.format === "json" && !isJsonDocument(parsed.data.body)) ||
        (request.url === inventory?.url &&
          !matchesInventoryDocument(inventory, parsed.data.body)) ||
        parsed.data.observedAt < captures.at(-1)!.observedAt
      )
        return;
      remaining -= Buffer.byteLength(parsed.data.body);
      if (remaining < 0) return;
      captures.push(parsed.data);
    }
  }
}

import { load } from "cheerio";
import { programCaptureInputFor, type Capture } from "./capture.ts";
import { discoverProgramHtmlChildren } from "./program-html-links.ts";
import { RecipeReplayError } from "./replay.ts";
import type { RecipeBinding } from "./schema.ts";

/** Match parser input against the immutable registered binding. */
export function programCaptureInput(binding: RecipeBinding, captures: readonly Capture[]) {
  const { editionYear, documents } = prepareProgramCaptureInput(binding, captures);
  return { editionYear, documents };
}

export function prepareProgramCaptureInput(binding: RecipeBinding, captures: readonly Capture[]) {
  const { editionYear } = binding;
  const routes = programDocumentRoutes(binding);
  const allowed = new Set(routes.map(({ url }) => url));
  const byUrl = new Map<string, Capture>();
  if (binding.linkedHtml && captures.length > binding.linkedHtml.children.length + 1)
    throw new RecipeReplayError(
      "Executable recipe received more linked HTML captures than its roles",
    );
  for (const capture of captures) {
    const { success, data } = parseProgramCapture(binding, capture);
    if (
      !success ||
      (!binding.linkedHtml && !allowed.has(data.url)) ||
      byUrl.has(data.url) ||
      (!binding.linkedText && data.format === "text") ||
      (programDocumentMaxBytes(binding, data.url) !== undefined && data.format !== "html")
    )
      throw new RecipeReplayError(
        "Executable recipe received an unauthorized or duplicate capture",
      );
    byUrl.set(data.url, data);
  }
  const entry = byUrl.get(routes[0].url);
  if (!entry) throw new RecipeReplayError("Executable recipe needs the exact entry capture");
  if (binding.linkedHtml) {
    const discovery = discoverProgramHtmlChildren(binding, entry);
    if (discovery.status !== "proved")
      throw new RecipeReplayError("Executable recipe cannot prove its linked HTML routes");
    const documents = [{ ...entry, stepId: "entry" }];
    for (const role of discovery.roles) {
      if (role.outcome === "absent") continue;
      const capture = byUrl.get(role.url);
      if (
        !capture ||
        capture.format !== "html" ||
        !capture.body.trim() ||
        capture.observedAt < documents.at(-1)!.observedAt
      )
        throw new RecipeReplayError(
          "Executable recipe needs all approved linked HTML captures in order",
        );
      documents.push({ ...capture, stepId: role.role });
    }
    if (documents.length !== byUrl.size)
      throw new RecipeReplayError("Executable recipe received an unapproved linked HTML capture");
    return { editionYear, documents, linkedHtml: discovery.roles };
  }
  const documents = routes.flatMap(({ url, stepId }) => {
    const capture = byUrl.get(url);
    return capture ? [{ ...capture, stepId }] : [];
  });
  if (binding.linkedText) {
    const [parent, child] = documents;
    if (
      !parent ||
      !child ||
      child.format !== "text" ||
      !child.body.trim() ||
      parent.observedAt > child.observedAt ||
      !provesLinkedTextRoute(binding, parent)
    )
      throw new RecipeReplayError("Executable recipe needs the exact linked text capture");
  }
  return { editionYear, documents };
}

export function programDocumentMaxBytes(binding: RecipeBinding, url: unknown) {
  const child = requiredProgramHtmlChild(binding);
  if (child && url === binding.origin + child.targetPath) return child.maxBytes;
  return binding.entryMaxBytes;
}

export function requiredProgramHtmlChild(binding: RecipeBinding) {
  const child = binding.linkedHtml?.children[0];
  return child?.kind === "requiredDocument" ? child : undefined;
}

/** Expected count for immutable native program bindings that do not discover optional roles. */
export function nativeProgramDocumentCount(binding: RecipeBinding) {
  const required = requiredProgramHtmlChild(binding);
  if (binding.linkedHtml && !required) return;
  return binding.linkedText || required ? 2 : 1;
}

export function parseProgramCapture(binding: RecipeBinding, value: unknown) {
  const url = value && typeof value === "object" && "url" in value ? value.url : undefined;
  return programCaptureInputFor(programDocumentMaxBytes(binding, url)).safeParse(value);
}

export function programDocumentRoutes({ origin, entryPath, documentPaths }: RecipeBinding) {
  const paths = [entryPath, ...documentPaths.filter((path) => path !== entryPath)];
  return paths.map((path, index) => ({
    url: origin + path,
    stepId: index === 0 ? "entry" : `document-${index}`,
  }));
}

/** An exact root-relative or absolute active module link from the approved parent. */
export function provesLinkedTextRoute(binding: RecipeBinding, parent: Capture) {
  const { linkedText, origin, entryPath } = binding;
  if (!linkedText || parent.format !== "html" || parent.url !== origin + entryPath) return false;
  const html = load(parent.body);
  const scripts = html(linkedText.selector);
  const target = scripts.attr("src");
  return (
    !html("base[href]").length &&
    scripts.length === 1 &&
    scripts.is('script[type="module"][src]') &&
    !!scripts.closest("head, body").length &&
    !scripts.closest("template, noscript").length &&
    scripts.attr("crossorigin")?.trim().toLowerCase() !== "use-credentials" &&
    (target === linkedText.documentPath || target === origin + linkedText.documentPath)
  );
}

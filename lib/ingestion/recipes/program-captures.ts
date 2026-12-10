import { load } from "cheerio";
import { programCaptureInputSchema, type Capture } from "./capture.ts";
import { RecipeReplayError } from "./replay.ts";
import type { RecipeBinding } from "./schema.ts";

/** Match parser input against the immutable registered binding. */
export function programCaptureInput(binding: RecipeBinding, captures: readonly Capture[]) {
  const { editionYear } = binding;
  const routes = programDocumentRoutes(binding);
  const allowed = new Set(routes.map(({ url }) => url));
  const byUrl = new Map<string, Capture>();
  for (const capture of captures) {
    const { success, data } = programCaptureInputSchema.safeParse(capture);
    if (
      !success ||
      !allowed.has(data.url) ||
      byUrl.has(data.url) ||
      (!binding.linkedText && data.format === "text")
    )
      throw new RecipeReplayError(
        "Executable recipe received an unauthorized or duplicate capture",
      );
    byUrl.set(data.url, data);
  }
  if (!byUrl.has(routes[0].url))
    throw new RecipeReplayError("Executable recipe needs the exact entry capture");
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

import { captureInput, type Capture } from "./capture.ts";
import { RecipeReplayError } from "./replay.ts";
import type { RecipeBinding } from "./schema.ts";

/** Match parser input against the immutable registered binding. */
export function programCaptureInput(binding: RecipeBinding, captures: readonly Capture[]) {
  const { editionYear } = binding;
  const routes = programDocumentRoutes(binding);
  const allowed = new Set(routes.map(({ url }) => url));
  const byUrl = new Map<string, Capture>();
  for (const capture of captures) {
    const { success, data } = captureInput.safeParse(capture);
    if (!success || !allowed.has(data.url) || byUrl.has(data.url))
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
  return { editionYear, documents };
}

export function programDocumentRoutes({ origin, entryPath, documentPaths }: RecipeBinding) {
  const paths = [entryPath, ...documentPaths.filter((path) => path !== entryPath)];
  return paths.map((path, index) => ({
    url: origin + path,
    stepId: index === 0 ? "entry" : `document-${index}`,
  }));
}

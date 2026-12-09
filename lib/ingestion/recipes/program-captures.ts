import { captureInput, type Capture } from "./capture.ts";
import { RecipeReplayError } from "./replay.ts";
import type { RecipeBinding } from "./schema.ts";

/** Match parser input against the immutable registered binding. */
export function programCaptureInput(binding: RecipeBinding, captures: readonly Capture[]) {
  const { entryPath, documentPaths, origin, editionYear } = binding;
  const paths = [entryPath, ...documentPaths.filter((path) => path !== entryPath)];
  const allowed = new Set(paths.map((path) => origin + path));
  const byUrl = new Map<string, Capture>();
  for (const capture of captures) {
    const { success, data } = captureInput.safeParse(capture);
    if (!success || !allowed.has(data.url) || byUrl.has(data.url))
      throw new RecipeReplayError(
        "Executable recipe received an unauthorized or duplicate capture",
      );
    byUrl.set(data.url, data);
  }
  if (!byUrl.has(origin + entryPath))
    throw new RecipeReplayError("Executable recipe needs the exact entry capture");
  const documents = paths.flatMap((path, index) => {
    const capture = byUrl.get(origin + path);
    return capture ? [{ ...capture, stepId: index === 0 ? "entry" : `document-${index}` }] : [];
  });
  return { editionYear, documents };
}

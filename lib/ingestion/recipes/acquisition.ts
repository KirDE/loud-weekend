import {
  captureContentType,
  type AcquisitionFailure as Failure,
  type Capture,
  type CaptureAcquisition,
  type CaptureFailure,
} from "./capture.ts";
import {
  RECIPE_ACQUISITION_MS,
  createLocalRecipeOriginBudget,
  type RecipeOriginBudget,
} from "./origin-budget.ts";
import { diagnoseRecipeReplay } from "./replay.ts";
import { MAX_DOCUMENT_BYTES, validateRecipePair } from "./schema.ts";

/** Trusted capability: one policy-checked GET; no redirects, retries, or fallback. No default live adapter. */
type RequestDocument = (
  url: string,
  options: { redirect: "manual"; signal: AbortSignal },
) => Promise<Response>;
type AcquiredDocument = { body: string; observedAt: string; receipt: CaptureAcquisition };

async function readBody(
  response: Response,
  signal: AbortSignal,
): Promise<{ body: string } | Failure> {
  const reader = response.body?.getReader();
  if (!reader) return { body: "" };
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const chunks: string[] = [];
  let bytes = 0;
  let done = false;
  try {
    while (!done) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) {
        done = true;
        break;
      }
      bytes += chunk.value.byteLength;
      if (bytes > MAX_DOCUMENT_BYTES) return { reason: "bodyTooLarge" };
      try {
        chunks.push(decoder.decode(chunk.value, { stream: true }));
      } catch {
        return { reason: "invalidEncoding" };
      }
    }
    try {
      return { body: chunks.join("") + decoder.decode() };
    } catch {
      return { reason: "invalidEncoding" };
    }
  } finally {
    try {
      if (!done) await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
}

function supportsFormat(contentType: string, format: Capture["format"]) {
  return format === "html"
    ? contentType === "text/html" || contentType === "application/xhtml+xml"
    : contentType === "application/json" ||
        (contentType.startsWith("application/") && contentType.endsWith("+json"));
}

/** Native callers must supply the shared database budget; the default is for offline fixtures. */
export function createRecipeAcquirer(
  request: RequestDocument,
  now: () => number = Date.now,
  claimOrigin: RecipeOriginBudget = createLocalRecipeOriginBudget(now),
) {
  async function fetchDocument(
    url: string,
    format: Capture["format"],
    signal: AbortSignal,
    pause: (value: string | null) => void,
  ): Promise<AcquiredDocument | Failure> {
    try {
      signal.throwIfAborted();
      const response = await request(url, { redirect: "manual", signal });
      if (response.redirected || (response.url !== "" && response.url !== url)) {
        await response.body?.cancel();
        return { reason: "destinationChanged" };
      }
      if (response.status !== 200) {
        if (
          response.status === 429 ||
          (response.status === 503 && response.headers.has("retry-after"))
        ) {
          pause(response.headers.get("retry-after"));
        }
        await response.body?.cancel();
        return { reason: "http", status: response.status };
      }
      const declaredType = response.headers.get("content-type");
      const contentType = captureContentType(declaredType);
      // The pinned recipe still chooses the parser; an explicit contradictory header cannot authorize input.
      if (declaredType !== null && (contentType === null || !supportsFormat(contentType, format))) {
        await response.body?.cancel();
        return { reason: "unexpectedContentType" };
      }
      const result = await readBody(response, signal);
      signal.throwIfAborted();
      if (!("body" in result)) return result;
      return {
        ...result,
        observedAt: new Date(now()).toISOString(),
        receipt: {
          requestedUrl: url,
          finalUrl: response.url || url,
          redirects: [],
          status: response.status,
          contentType,
        },
      };
    } catch {
      return { reason: signal.aborted ? "deadline" : "transport" };
    }
  }

  async function acquireOne(
    origin: string,
    url: string,
    format: Capture["format"],
    signal: AbortSignal,
    deadline: number,
  ): Promise<AcquiredDocument | Failure> {
    if (signal.aborted || performance.now() >= deadline) return { reason: "deadline" };
    const claim = await claimOrigin(origin);
    if ("reason" in claim) return claim;
    let retryAfter: string | null | undefined;
    let result: AcquiredDocument | Failure;
    let owned: boolean;
    try {
      result =
        performance.now() >= deadline
          ? { reason: "deadline" }
          : await fetchDocument(url, format, signal, (value) => {
              retryAfter = value;
            });
    } finally {
      owned = await claim.finish(retryAfter);
    }
    // A worker whose fence expired cannot supply evidence for this request.
    return owned && !signal.aborted && performance.now() < deadline
      ? result
      : { reason: "deadline" };
  }

  return async (bindingInput: unknown, recipeInput: unknown) => {
    const { binding, recipe } = validateRecipePair(bindingInput, recipeInput);
    const deadline = performance.now() + RECIPE_ACQUISITION_MS;
    const signal = AbortSignal.timeout(RECIPE_ACQUISITION_MS);
    const captures: Capture[] = [];
    const acquisition: CaptureAcquisition[] = [];
    const failures: CaptureFailure[] = [];
    let replay = diagnoseRecipeReplay(binding, recipe, captures);
    for (const [index, step] of recipe.steps.entries()) {
      // Only a missing capture with valid discovery is eligible. A failed parent never opens a route.
      const candidate = replay.steps[index];
      if (candidate.outcome !== "failed" || candidate.reason !== "captureUnavailable") continue;
      const url =
        step.access.kind === "entry"
          ? binding.origin + binding.entryPath
          : candidate.discovery?.targetUrl;
      if (!url) continue;
      const result = await acquireOne(binding.origin, url, step.format, signal, deadline);
      if ("reason" in result) {
        failures.push({ ...result, stepId: step.id });
        continue;
      }
      const { receipt, ...input } = result;
      captures.push({ ...input, url, format: step.format });
      acquisition.push(receipt);
      replay = diagnoseRecipeReplay(binding, recipe, captures);
    }
    return { captures, acquisition, failures, replay };
  };
}

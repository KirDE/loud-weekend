import {
  captureContentType,
  supportsCaptureFormat,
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
import { programDocumentRoutes, provesLinkedTextRoute } from "./program-captures.ts";
import { diagnoseRecipeReplay } from "./replay.ts";
import {
  MAX_DOCUMENT_BYTES,
  recipeBinding,
  recipeEntryFetchUrl,
  recipeStepByteLimit,
  recipeStepPath,
  validateRecipePair,
} from "./schema.ts";

/** Trusted capability: one policy-checked GET; no redirects, retries, or fallback. No default live adapter. */
type RequestDocument = (
  url: string,
  options: { redirect: "manual"; signal: AbortSignal },
) => Promise<Response>;
type AcquiredDocument = Omit<Capture, "url"> & { receipt: CaptureAcquisition };

async function readBody(
  response: Response,
  signal: AbortSignal,
  maxBytes: number,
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
      if (bytes > maxBytes) return { reason: "bodyTooLarge" };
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

function createBoundedRecipeRequest(
  request: RequestDocument,
  now: () => number,
  claimOrigin: RecipeOriginBudget,
) {
  async function fetchDocument(
    url: string,
    expectedFormat: Capture["format"] | undefined,
    maxBytes: number,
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
      const format =
        expectedFormat ??
        (contentType &&
          (supportsCaptureFormat(contentType, "html")
            ? "html"
            : supportsCaptureFormat(contentType, "json")
              ? "json"
              : undefined));
      // The pinned recipe still chooses the parser; an explicit contradictory header cannot authorize input.
      if (
        !format ||
        (format === "text" && contentType === null) ||
        (declaredType !== null &&
          (contentType === null || !supportsCaptureFormat(contentType, format)))
      ) {
        await response.body?.cancel();
        return { reason: "unexpectedContentType" };
      }
      const result = await readBody(response, signal, maxBytes);
      signal.throwIfAborted();
      if (!("body" in result)) return result;
      return {
        ...result,
        format,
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

  return async function acquireOne(
    origin: string,
    url: string,
    expectedFormat: Capture["format"] | undefined,
    maxBytes: number,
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
          : await fetchDocument(url, expectedFormat, maxBytes, signal, (value) => {
              retryAfter = value;
            });
    } finally {
      owned = await claim.finish(retryAfter);
    }
    // A worker whose fence expired cannot supply evidence for this request.
    return owned && !signal.aborted && performance.now() < deadline
      ? result
      : { reason: "deadline" };
  };
}

/** Native callers must supply the shared database budget; the default is for offline fixtures. */
export function createRecipeAcquirer(
  request: RequestDocument,
  now: () => number = Date.now,
  claimOrigin: RecipeOriginBudget = createLocalRecipeOriginBudget(now),
) {
  const acquireOne = createBoundedRecipeRequest(request, now, claimOrigin);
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
      const url = binding.origin + recipeStepPath(binding, step);
      const result = await acquireOne(
        binding.origin,
        url,
        step.format,
        recipeStepByteLimit(step),
        signal,
        deadline,
      );
      if ("reason" in result) {
        failures.push({ ...result, stepId: step.id });
        continue;
      }
      const { receipt, ...input } = result;
      captures.push({ ...input, url });
      acquisition.push(receipt);
      replay = diagnoseRecipeReplay(binding, recipe, captures);
    }
    return { captures, acquisition, failures, replay };
  };
}

/** Acquire the exact direct entry or its one independently authorized linked document. */
export function createProgramAcquirer(
  request: RequestDocument,
  claimOrigin: RecipeOriginBudget,
  now: () => number = Date.now,
) {
  const acquireOne = createBoundedRecipeRequest(request, now, claimOrigin);
  return async (bindingInput: unknown, requestedUrl?: string) => {
    const binding = recipeBinding.parse(bindingInput);
    const routes = programDocumentRoutes(binding);
    const route =
      requestedUrl === undefined ? routes[0] : routes.find(({ url }) => url === requestedUrl);
    if (!route) throw new Error("Program requested a document outside its bound public routes");
    if (binding.linkedText && route.stepId !== "entry")
      throw new Error("Linked text requires acquisition of its approved parent");
    const signal = AbortSignal.timeout(RECIPE_ACQUISITION_MS);
    const deadline = performance.now() + RECIPE_ACQUISITION_MS;
    const result = await acquireOne(
      binding.origin,
      route.stepId === "entry" ? recipeEntryFetchUrl(binding) : route.url,
      binding.linkedText ? "html" : undefined,
      MAX_DOCUMENT_BYTES,
      signal,
      deadline,
    );
    if ("reason" in result)
      return { captures: [], acquisition: [], failures: [{ ...result, stepId: route.stepId }] };
    const { receipt, ...capture } = result;
    const parent = { ...capture, url: route.url };
    if (!binding.linkedText) return { captures: [parent], acquisition: [receipt], failures: [] };
    const child = routes[1];
    const unavailable = (failure: Failure) => ({
      captures: [],
      acquisition: [],
      failures: [{ ...failure, stepId: child.stepId }],
    });
    if (!provesLinkedTextRoute(binding, parent)) return unavailable({ reason: "linkEvidence" });
    const linked = await acquireOne(
      binding.origin,
      child.url,
      "text",
      MAX_DOCUMENT_BYTES,
      signal,
      deadline,
    );
    if ("reason" in linked) return unavailable(linked);
    const { receipt: linkedReceipt, ...linkedCapture } = linked;
    if (!linkedCapture.body.trim()) return unavailable({ reason: "emptyBody" });
    return {
      captures: [parent, { ...linkedCapture, url: child.url }],
      acquisition: [receipt, linkedReceipt],
      failures: [],
    };
  };
}

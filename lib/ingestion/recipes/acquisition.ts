import type { Capture } from "./capture.ts";
import { diagnoseRecipeReplay } from "./replay.ts";
import { MAX_DOCUMENT_BYTES, validateRecipePair } from "./schema.ts";

/** Trusted capability: one policy-checked GET; no redirects, retries, or fallback. No default live adapter. */
type RequestDocument = (
  url: string,
  options: { redirect: "manual"; signal: AbortSignal },
) => Promise<Response>;
type Failure =
  | {
      reason:
        | "originBusy"
        | "destinationChanged"
        | "bodyTooLarge"
        | "invalidEncoding"
        | "transport"
        | "deadline";
    }
  | { reason: "originPaused"; retryAt: number }
  | { reason: "http"; status: number };

function retryDeadline(value: string | null, now: number): number {
  const minimum = now + 1_000;
  if (value !== null && /^\d+$/.test(value)) {
    return Math.max(minimum, Math.min(Number.MAX_SAFE_INTEGER, now + Number(value) * 1_000));
  }
  const date = value?.endsWith(" GMT") ? Date.parse(value) : NaN;
  return Number.isFinite(date) ? Math.max(minimum, date) : now + 30_000;
}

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

/** Share one instance across bindings in a worker. Preflight/fixtures only; no scheduler or DB writes. */
export function createRecipeAcquirer(request: RequestDocument, now: () => number = Date.now) {
  const active = new Set<string>();
  const pauses = new Map<string, number>();

  async function acquireOne(
    origin: string,
    url: string,
    signal: AbortSignal,
  ): Promise<{ body: string; observedAt: string } | Failure> {
    if (signal.aborted) return { reason: "deadline" };
    const time = now();
    for (const [key, until] of pauses) if (time >= until) pauses.delete(key);
    const retryAt = pauses.get(origin);
    if (retryAt !== undefined) return { reason: "originPaused", retryAt };
    if (active.has(origin)) return { reason: "originBusy" };
    active.add(origin);
    try {
      const response = await request(url, { redirect: "manual", signal });
      if (response.redirected || (response.url !== "" && response.url !== url)) {
        await response.body?.cancel();
        return { reason: "destinationChanged" };
      }
      if (!response.ok) {
        if (
          response.status === 429 ||
          (response.status === 503 && response.headers.has("retry-after"))
        ) {
          pauses.set(origin, retryDeadline(response.headers.get("retry-after"), now()));
        }
        await response.body?.cancel();
        return { reason: "http", status: response.status };
      }
      const result = await readBody(response, signal);
      signal.throwIfAborted();
      return "body" in result ? { ...result, observedAt: new Date(now()).toISOString() } : result;
    } catch {
      return { reason: signal.aborted ? "deadline" : "transport" };
    } finally {
      active.delete(origin);
    }
  }

  return async (bindingInput: unknown, recipeInput: unknown) => {
    const { binding, recipe } = validateRecipePair(bindingInput, recipeInput);
    const signal = AbortSignal.timeout(20_000);
    const captures: Capture[] = [];
    const failures: (Failure & { stepId: string })[] = [];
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
      const result = await acquireOne(binding.origin, url, signal);
      if ("reason" in result) {
        failures.push({ ...result, stepId: step.id });
        continue;
      }
      captures.push({ ...result, url, format: step.format });
      replay = diagnoseRecipeReplay(binding, recipe, captures);
    }
    return { captures, failures, replay };
  };
}

import { createHash } from "node:crypto";
import { logoProjection, pageLogo } from "../public-page-route.mjs";
import {
  MAX_LOGO_BYTES,
  captureContentType,
  supportsCaptureFormat,
  supportsPageFormat,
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
import {
  programDocumentMaxBytes,
  programDocumentRoutes,
  provesLinkedTextRoute,
  ticketDocumentRoutes,
} from "./program-captures.ts";
import {
  discoverProgramHtmlChainLink,
  discoverLiveProgramHtmlChildren,
  provesProgramHtmlChainLink,
} from "./program-html-links.ts";
import { diagnoseRecipeReplay } from "./replay.ts";
import { collectSequence } from "./program-page-sequence.ts";
import { inventoryMediaType, inventoryRoute } from "./inventory-document.ts";
import { acquireInventory, readInventoryOperation } from "./inventory-acquisition.ts";
import { createNativeRecipeRequest } from "./native-transport.ts";
import {
  type RecipeBinding,
  MAX_DOCUMENT_BYTES,
  recipeBinding,
  recipeEntryFetchUrl,
  recipeStepByteLimit,
  recipeStepPath,
  validateRecipePair,
} from "./schema.ts";

export type RecipeDocumentRequestOptions = {
  redirect: "manual";
  signal: AbortSignal;
  linkedHtmlParent?: Capture;
};

/** Trusted capability: one policy-checked GET; no redirects, retries, or fallback. No default live adapter. */
type RequestDocument = (url: string, options: RecipeDocumentRequestOptions) => Promise<Response>;
type AcquiredDocument = Omit<Capture, "url"> & { receipt: CaptureAcquisition };

const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");

async function readBody(
  response: Response,
  signal: AbortSignal,
  maxBytes: number,
  logo?: { url: string; sha256: string },
): Promise<{ body: string; logo?: CaptureAcquisition["logo"] } | Failure> {
  const reader = response.body?.getReader();
  if (!reader) return logo ? { reason: "emptyBody" } : { body: "" };
  const hash = logo && createHash("sha256");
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
      if (hash) {
        const offset = bytes - chunk.value.byteLength;
        for (let i = offset; i < Math.min(pngSignature.length, bytes); i++) {
          if (chunk.value[i - offset] !== pngSignature[i]) return { reason: "invalidEncoding" };
        }
        hash.update(chunk.value);
        continue;
      }
      try {
        chunks.push(decoder.decode(chunk.value, { stream: true }));
      } catch {
        return { reason: "invalidEncoding" };
      }
    }
    if (logo && hash) {
      if (bytes < pngSignature.length || hash.digest("hex") !== logo.sha256)
        return { reason: "linkEvidence" };
      return { body: logoProjection(logo.url, logo.sha256), logo: { bytes, sha256: logo.sha256 } };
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
    linkedHtmlParent?: Capture,
    sequence?: RecipeBinding["pageSequence"],
  ): Promise<AcquiredDocument | Failure> {
    try {
      signal.throwIfAborted();
      const response = await request(url, {
        redirect: "manual",
        signal,
        ...(linkedHtmlParent && { linkedHtmlParent }),
      });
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
      const logo = sequence && pageLogo(sequence.routes, url);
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
        ((format === "text" || logo) && contentType === null) ||
        (declaredType !== null &&
          (contentType === null ||
            !(sequence
              ? supportsPageFormat(contentType, format, url, logo)
              : supportsCaptureFormat(contentType, format))))
      ) {
        await response.body?.cancel();
        return { reason: "unexpectedContentType" };
      }
      const result = await readBody(
        response,
        signal,
        logo ? Math.min(maxBytes, MAX_LOGO_BYTES) : maxBytes,
        logo && { url, sha256: logo.sha256 },
      );
      signal.throwIfAborted();
      if (!("body" in result)) return result;
      return {
        body: result.body,
        format,
        observedAt: new Date(now()).toISOString(),
        receipt: {
          requestedUrl: url,
          finalUrl: response.url || url,
          redirects: [],
          status: response.status,
          contentType,
          ...(result.logo && { logo: result.logo }),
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
    linkedHtmlParent?: Capture,
    sequence?: RecipeBinding["pageSequence"],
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
          : await fetchDocument(
              url,
              expectedFormat,
              maxBytes,
              signal,
              (value) => {
                retryAfter = value;
              },
              linkedHtmlParent,
              sequence,
            );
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
        step.access.kind === "entry" ? recipeEntryFetchUrl(binding) : url,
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

/** Acquire the exact direct entry and any independently authorized linked documents. */
export function programAcquirerFor(
  binding: Parameters<typeof createNativeRecipeRequest>[0],
  claimOrigin: RecipeOriginBudget,
  requestForBinding: typeof createNativeRecipeRequest & {
    inventory?: typeof readInventoryOperation;
  },
) {
  return createProgramAcquirer(
    requestForBinding(binding),
    claimOrigin,
    Date.now,
    requestForBinding === createNativeRecipeRequest
      ? readInventoryOperation
      : requestForBinding.inventory,
  );
}

export function createProgramAcquirer(
  request: RequestDocument,
  claimOrigin: RecipeOriginBudget,
  now: () => number = Date.now,
  readProvider?: typeof readInventoryOperation,
) {
  const acquireOne = createBoundedRecipeRequest(request, now, claimOrigin);
  return async (bindingInput: unknown, requestedUrl?: string) => {
    const binding = recipeBinding.parse(bindingInput);
    const routes = programDocumentRoutes(binding);
    const route =
      requestedUrl === undefined ? routes[0] : routes.find(({ url }) => url === requestedUrl);
    if (!route) throw new Error("Program requested a document outside its bound public routes");
    if (
      (binding.linkedText || binding.linkedHtml || binding.linkedHtmlChain) &&
      route.stepId !== "entry"
    )
      throw new Error("Linked acquisition requires its approved parent");
    const signal = AbortSignal.timeout(RECIPE_ACQUISITION_MS);
    const deadline = performance.now() + RECIPE_ACQUISITION_MS;
    const result = await acquireOne(
      binding.origin,
      route.stepId === "entry" ? recipeEntryFetchUrl(binding) : route.url,
      binding.linkedText ||
        binding.pageSequence ||
        binding.ticketSupplement ||
        binding.linkedHtml ||
        binding.linkedHtmlChain ||
        binding.entryMaxBytes ||
        binding.registeredFetchUrl
        ? "html"
        : undefined,
      binding.entryMaxBytes ?? MAX_DOCUMENT_BYTES,
      signal,
      deadline,
    );
    if ("reason" in result)
      return { captures: [], acquisition: [], failures: [{ ...result, stepId: route.stepId }] };
    const { receipt, ...capture } = result;
    const parent = { ...capture, url: route.url };
    const unavailable = (stepId: string, failure: Failure) => ({
      captures: [],
      acquisition: [],
      failures: [{ ...failure, stepId }],
    });
    if (binding.pageSequence) {
      const inventory = inventoryRoute(binding.pageSequence);
      if (receipt.contentType === null)
        return unavailable("entry", { reason: "unexpectedContentType" });
      const acquisition = [receipt];
      let logoOverhead = 0;
      let failed: Failure | undefined;
      const captures = await collectSequence(
        binding,
        parent,
        async ({ url, format, parent, remaining }) => {
          if (remaining <= logoOverhead) {
            failed = { reason: "bodyTooLarge" };
            return;
          }
          const limit = Math.min(remaining - logoOverhead, MAX_DOCUMENT_BYTES);
          const projected = inventory && inventory.url === url;
          if (projected && !readProvider) return;
          const result =
            projected && readProvider
              ? await acquireInventory(inventory, readProvider, claimOrigin, signal, now, limit)
              : await acquireOne(
                  new URL(url).origin,
                  url,
                  format,
                  limit,
                  signal,
                  deadline,
                  parent,
                  binding.pageSequence,
                );
          if ("reason" in result) {
            failed = result;
            return;
          }
          if (
            !result.receipt.contentType ||
            (result.receipt.contentType === inventoryMediaType) !== Boolean(projected)
          ) {
            failed = { reason: "unexpectedContentType" };
            return;
          }
          const { receipt, ...doc } = result;
          if (receipt.logo)
            logoOverhead = Math.max(0, receipt.logo.bytes - Buffer.byteLength(doc.body));
          acquisition.push(receipt);
          return { ...doc, url };
        },
        deadline,
      );
      if (!captures)
        return unavailable(
          "page-" + acquisition.length,
          failed ?? { reason: signal.aborted ? "deadline" : "linkEvidence" },
        );
      return { captures, acquisition, failures: [] };
    }
    const acquireHtml = async (
      url: string,
      from: Capture,
    ): Promise<{ capture: Capture; receipt: CaptureAcquisition } | Failure> => {
      const result = await acquireOne(
        binding.origin,
        url,
        "html",
        programDocumentMaxBytes(binding, url) ?? MAX_DOCUMENT_BYTES,
        signal,
        deadline,
        from,
      );
      if ("reason" in result) return result;
      if (result.receipt.contentType === null) return { reason: "unexpectedContentType" };
      if (!result.body.trim()) return { reason: "emptyBody" };
      if (result.observedAt < from.observedAt) return { reason: "transport" };
      const { receipt, ...input } = result;
      return { capture: { ...input, url }, receipt };
    };
    if (binding.registeredFetchUrl && receipt.contentType === null)
      return unavailable("entry", { reason: "unexpectedContentType" });
    const tickets = ticketDocumentRoutes(binding);
    if (tickets) {
      if (!receipt.contentType) return unavailable("entry", { reason: "unexpectedContentType" });
      if (!parent.body.trim()) return unavailable("entry", { reason: "emptyBody" });
      const captures = [parent];
      const acquisition = [receipt];
      for (const { stepId, requestedUrl, format } of tickets.slice(1)) {
        const previous = captures.at(-1)!;
        const item = await acquireOne(
          new URL(requestedUrl).origin,
          requestedUrl,
          format,
          MAX_DOCUMENT_BYTES,
          signal,
          deadline,
          previous,
        );
        if ("reason" in item) return unavailable(stepId, item);
        if (!item.receipt.contentType)
          return unavailable(stepId, { reason: "unexpectedContentType" });
        if (!item.body.trim()) return unavailable(stepId, { reason: "emptyBody" });
        if (item.observedAt < previous.observedAt)
          return unavailable(stepId, { reason: "transport" });
        const { receipt: proof, ...data } = item;
        captures.push({ ...data, url: requestedUrl });
        acquisition.push(proof);
      }
      return { captures, acquisition, failures: [] };
    }
    if (binding.linkedHtmlChain) {
      const { first, second } = binding.linkedHtmlChain;
      if (receipt.contentType === null)
        return unavailable("entry", { reason: "unexpectedContentType" });
      const firstUrl = binding.origin + first.targetPath;
      if (!provesProgramHtmlChainLink(binding, parent, firstUrl))
        return unavailable(first.role, { reason: "linkEvidence" });
      const intermediate = await acquireHtml(firstUrl, parent);
      if ("reason" in intermediate) return unavailable(first.role, intermediate);
      const secondUrl = await discoverProgramHtmlChainLink(binding, intermediate.capture, deadline);
      if (!secondUrl)
        return unavailable(second.role, { reason: signal.aborted ? "deadline" : "linkEvidence" });
      const final = await acquireHtml(secondUrl, intermediate.capture);
      if ("reason" in final) return unavailable(second.role, final);
      return {
        captures: [parent, intermediate.capture, final.capture],
        acquisition: [receipt, intermediate.receipt, final.receipt],
        failures: [],
      };
    }
    if (binding.linkedHtml) {
      if (receipt.contentType === null)
        return unavailable("entry", { reason: "unexpectedContentType" });
      const discovery = await discoverLiveProgramHtmlChildren(binding, parent, deadline);
      if (discovery.status !== "proved")
        return unavailable(discovery.role, { reason: "linkEvidence" });
      const captures = [parent];
      const acquisition = [receipt];
      for (const role of discovery.roles) {
        if (role.outcome === "absent") continue;
        const result = await acquireHtml(role.url, parent);
        if ("reason" in result) return unavailable(role.role, result);
        if (result.capture.observedAt < captures.at(-1)!.observedAt)
          return unavailable(role.role, { reason: "transport" });
        captures.push(result.capture);
        acquisition.push(result.receipt);
      }
      return { captures, acquisition, failures: [] };
    }
    if (!binding.linkedText) return { captures: [parent], acquisition: [receipt], failures: [] };
    const child = routes[1];
    if (!provesLinkedTextRoute(binding, parent))
      return unavailable(child.stepId, { reason: "linkEvidence" });
    const linked = await acquireOne(
      binding.origin,
      child.url,
      "text",
      MAX_DOCUMENT_BYTES,
      signal,
      deadline,
    );
    if ("reason" in linked) return unavailable(child.stepId, linked);
    const { receipt: linkedReceipt, ...linkedCapture } = linked;
    if (!linkedCapture.body.trim()) return unavailable(child.stepId, { reason: "emptyBody" });
    return {
      captures: [parent, { ...linkedCapture, url: child.url }],
      acquisition: [receipt, linkedReceipt],
      failures: [],
    };
  };
}

import { Agent } from "undici";
import { fetchEbiletStock } from "../providers/ebilet.ts";
import { fetchPaylogicStock } from "../providers/paylogic.ts";
import { fetchWeezeventStock } from "../providers/weezevent.ts";
import { resolveRecipeAddress } from "./native-transport.ts";
import type { RecipeOriginBudget } from "./origin-budget.ts";
import type { AcquisitionFailure, CaptureAcquisition } from "./capture.ts";
import {
  inventoryMediaType,
  inventoryPlan,
  inventoryReceipts,
  type InventoryPage,
  type PublicInventory,
} from "./inventory-document.ts";

const maxResponse = 2_000_000;
type Read = (url: string, options: RequestInit, signal: AbortSignal) => Promise<Response>;

// The installed provider owns its public protocol. Each request is matched to the
// approved ordered operation before dialing one checked address with TLS.
export const readInventoryOperation: Read = async (url, options, signal) => {
  const { hostname } = new URL(url);
  const address = await resolveRecipeAddress(hostname, signal);
  const dispatcher = new Agent({
    maxResponseSize: maxResponse,
    connect: {
      family: address.family,
      lookup: (_host, _options, done) => done(null, address.address, address.family),
    },
  });
  try {
    const headers = new Headers(options.headers);
    headers.set("accept-encoding", "identity");
    const init = {
      ...options,
      headers,
      signal,
      redirect: "error" as const,
      cache: "no-store" as const,
      dispatcher,
    };
    const response = await fetch(url, init);
    if (response.status !== 200) {
      await response.body?.cancel();
      return response;
    }
    const encoding = response.headers.get("content-encoding");
    if (
      response.redirected ||
      response.url !== url ||
      (encoding && encoding !== "identity") ||
      response.headers.has("content-range")
    ) {
      await response.body?.cancel();
      throw new Error("Unusable inventory response");
    }
    const bytes = await response.arrayBuffer();
    if (!bytes.byteLength || bytes.byteLength > maxResponse)
      throw new Error("Inventory size mismatch");
    return new Response(bytes, { headers: response.headers });
  } finally {
    await dispatcher.destroy();
  }
};

async function readPublicStock(input: PublicInventory, read: typeof fetch) {
  switch (input.provider) {
    case "paylogic":
      return fetchPaylogicStock(input, read);
    case "ebilet":
      return fetchEbiletStock(input, read);
    case "weezevent":
      return fetchWeezeventStock(input, {
        fetchWithRetry: (url, headers) => read(url, { headers }),
        fetchOnce: read,
        readText: (r) => r.text(),
      });
  }
}

export async function acquireInventory(
  page: InventoryPage,
  read: Read,
  claimOrigin: RecipeOriginBudget,
  signal: AbortSignal,
  now: () => number,
  maxBytes: number,
): Promise<
  | AcquisitionFailure
  | { format: "json"; body: string; observedAt: string; receipt: CaptureAcquisition }
> {
  const {
    url,
    inventory: { source },
  } = page;
  const { operations } = inventoryPlan(source);
  let completed = 0;
  let failure: AcquisitionFailure | undefined;
  const once: typeof fetch = async (input, init = {}) => {
    const operation = operations[completed];
    signal.throwIfAborted();
    if (
      failure ||
      !operation ||
      typeof input !== "string" ||
      input !== operation.url ||
      (init.method ?? "GET") !== operation.method
    )
      throw new Error("Unexpected inventory operation");
    const claim = await claimOrigin(new URL(input).origin);
    if ("reason" in claim) {
      failure = claim;
      throw new Error("Inventory budget unavailable");
    }
    let pause: string | null | undefined;
    try {
      const response = await read(input, init, signal);
      if (
        response.status !== 200 ||
        response.redirected ||
        (response.url && response.url !== input)
      ) {
        if (
          response.status === 429 ||
          (response.status === 503 && response.headers.has("retry-after"))
        )
          pause = response.headers.get("retry-after");
        failure =
          response.status === 200
            ? { reason: "destinationChanged" }
            : { reason: "http", status: response.status };
        throw new Error("Inventory operation failed");
      }
      completed++;
      return response;
    } finally {
      if (!(await claim.finish(pause))) failure = { reason: "deadline" };
    }
  };
  try {
    const result = await readPublicStock(source, once);
    if (failure) return failure;
    signal.throwIfAborted();
    if (completed !== operations.length || !("html" in result)) return { reason: "transport" };
    const body = JSON.stringify({
      version: 1,
      provider: source.provider,
      requests: inventoryReceipts(source),
      data: JSON.parse(result.html),
    });
    if (Buffer.byteLength(body) > maxBytes) return { reason: "bodyTooLarge" };
    return {
      body,
      format: "json",
      observedAt: new Date(now()).toISOString(),
      receipt: {
        requestedUrl: url,
        finalUrl: url,
        status: 200,
        redirects: [],
        contentType: inventoryMediaType,
      },
    };
  } catch {
    return failure ?? { reason: signal.aborted ? "deadline" : "transport" };
  }
}

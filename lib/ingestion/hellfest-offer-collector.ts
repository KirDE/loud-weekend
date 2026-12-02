import type { PrismaClient } from "@prisma/client";
import { stageHellfestOffers } from "./ticket-offer-proposal-store.ts";

import { HELLFEST_OFFER_SOURCE as url } from "./adapters/hellfest-offers.ts";
import {
  extractHellfestResaleEvidence,
  hellfestResaleDestination,
  HELLFEST_RESALE_OFFICE,
} from "./adapters/hellfest-resale.ts";
const maxBytes = 2_000_000;

/** One ordinary public GET, no redirects, retries, seller calls or credentials.
 * The deadline covers headers AND streaming the decompressed body. Errors never
 * become empty/healthy observations. Kept separate from the global-status runner.
 */
type FetchOptions = { fetchImpl?: typeof fetch; timeoutMs?: number };

export function fetchHellfestOfferObservation(options: FetchOptions = {}) {
  return fetchHellfestDocument(url, options);
}

async function fetchHellfestDocument(documentUrl: string, options: FetchOptions) {
  const timeoutMs = options.timeoutMs ?? 20_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 20_000)
    throw new Error("Invalid Hellfest deadline");
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("Hellfest document deadline exceeded"));
    }, timeoutMs);
  });
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let response: Response | undefined;
  try {
    response = await Promise.race([
      (options.fetchImpl ?? fetch)(documentUrl, {
        method: "GET",
        redirect: "error",
        credentials: "omit",
        signal: controller.signal,
        headers: { accept: "text/html, application/xhtml+xml" },
      }),
      deadline,
    ]);
    if (response.status !== 200 || response.url !== documentUrl || response.redirected)
      throw new Error("Hellfest response identity/status mismatch");
    if (
      !/^(?:text\/html|application\/xhtml\+xml)(?:\s*;|\s*$)/i.test(
        response.headers.get("content-type") ?? "",
      )
    )
      throw new Error("Hellfest response is not HTML");
    const length = response.headers.get("content-length");
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > maxBytes))
      throw new Error("Hellfest document size unsupported");
    reader = response.body?.getReader();
    if (!reader) throw new Error("Empty Hellfest document");
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), deadline]);
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error("Hellfest document size unsupported");
      chunks.push(value);
    }
    if (!size) throw new Error("Empty Hellfest document");
    const html = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
    return {
      html,
      status: response.status,
      finalUrl: response.url,
      observedAt: new Date().toISOString(),
    };
  } finally {
    clearTimeout(timer!);
    // Never wait indefinitely on a stalled/malicious stream's cancellation.
    if (reader) void reader.cancel().catch(() => {});
    else if (response?.body) void response.body.cancel().catch(() => {});
    controller.abort();
  }
}

/** No shop or widget request: follow only the adapter-confirmed ordinary information link. */
export async function collectHellfestResaleObservation(
  editionYear: number,
  options: FetchOptions = {},
) {
  if (!Number.isInteger(editionYear) || editionYear < 2000 || editionYear > 2100)
    throw new Error("Invalid Hellfest resale edition");
  const office = await fetchHellfestDocument(HELLFEST_RESALE_OFFICE, options);
  const destination = hellfestResaleDestination(office, editionYear);
  if (!destination) return null;
  const resale = await fetchHellfestDocument(destination, options);
  const observedAt = resale.observedAt;
  if (!extractHellfestResaleEvidence({ office, resale, editionYear, observedAt })) return null;
  return { office, resale, observedAt };
}

/** Explicit pending staging only; no production runner or public publication.
 * Timestamp and provenance come from transport, not a caller-built offer batch.
 */
export async function collectPendingHellfestOffers(
  db: PrismaClient,
  editionId: string,
  options: {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  } = {},
) {
  const observation = await fetchHellfestOfferObservation(options);
  return stageHellfestOffers(db, { editionId, ...observation });
}

import { lookup } from "node:dns/promises";
import type { LookupAddress } from "node:dns";
import { addAbortListener } from "node:events";
import { get, type RequestOptions } from "node:https";
import type { ClientRequest, IncomingMessage } from "node:http";
import { BlockList, isIP } from "node:net";
import { pipeline, Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import { SOURCE_HTTP_HEADERS } from "../source-http-headers.ts";
import type { RecipeDocumentRequestOptions } from "./acquisition.ts";
import { ticketDocumentRoutes } from "./program-captures.ts";
import {
  discoverLiveProgramHtmlChildren,
  provesProgramHtmlChainLink,
} from "./program-html-links.ts";
import { recipeBinding, recipeEntryFetchUrl } from "./schema.ts";
import { pageLogo } from "../public-page-route.mjs";
import { sequenceTargets } from "./program-page-sequence.ts";
import { inventoryRoute } from "./inventory-document.ts";

const special = new BlockList();
for (const [prefix, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) {
  special.addSubnet(prefix, bits, "ipv4");
}
for (const [prefix, bits] of [
  ["2001::", 23], // IETF protocol assignments, including Teredo.
  ["2001:db8::", 32],
  ["2002::", 16], // 6to4.
  ["3fff::", 20],
] as const) {
  special.addSubnet(prefix, bits, "ipv6");
}
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

function publicAddress({ address, family }: LookupAddress): boolean {
  if (address.includes("%") || isIP(address) !== family) return false;
  if (family === 4) return !special.check(address, "ipv4");
  return family === 6 && globalV6.check(address, "ipv6") && !special.check(address, "ipv6");
}

type Resolve = (hostname: string) => Promise<LookupAddress[]>;
type Get = (options: RequestOptions, receive: (message: IncomingMessage) => void) => ClientRequest;

async function resolveWithDeadline(resolve: Resolve, host: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const result = Promise.withResolvers<LookupAddress[]>();
  const onAbort = addAbortListener(signal, () => result.reject(signal.reason));
  try {
    return await Promise.race([resolve(host), result.promise]);
  } finally {
    onAbort[Symbol.dispose]();
  }
}

export async function resolveRecipeAddress(
  hostname: string,
  signal: AbortSignal,
  resolve: Resolve = (host) => lookup(host, { all: true }),
) {
  const answers = await resolveWithDeadline(resolve, hostname, signal);
  if (!answers[0] || !answers.every(publicAddress))
    throw new Error("Recipe origin did not resolve exclusively to public addresses");
  signal.throwIfAborted();
  return answers[0];
}

function toRecipeResponse(message: IncomingMessage): Response {
  const status = message.statusCode ?? 0;
  const encoding = message.headers["content-encoding"]?.toLowerCase();
  const mediaType = message.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase();
  // A range representation is not a complete document, even with a mislabeled 200.
  const partial =
    message.headers["content-range"] !== undefined || mediaType === "multipart/byteranges";
  if (
    status >= 200 &&
    status < 300 &&
    (status !== 200 || partial || (encoding && !["identity", "gzip"].includes(encoding)))
  ) {
    throw new Error("Recipe document must be a complete, readable HTTP 200 response");
  }
  const headers = new Headers();
  // Only metadata used by acquisition. In particular, never follow Location.
  for (const name of ["content-type", "retry-after"]) {
    const value = message.headers[name];
    if (typeof value === "string") headers.set(name, value);
  }
  if (status === 304) {
    message.destroy();
    return new Response(null, { status, headers });
  }
  // Some caches send gzip although the request asks for identity. The reader's size limit applies to the
  // decoded stream, so a small response cannot expand without bound. A damaged stream fails the read.
  const decoded = encoding === "gzip" ? pipeline(message, createGunzip(), () => {}) : message;
  const body = Readable.toWeb(decoded, {
    strategy: { highWaterMark: 16_384, size: (chunk: Uint8Array) => chunk.byteLength },
  }) as ReadableStream<Uint8Array>;
  return new Response(body, { status, headers });
}

/** Bind to the already-authorized revision; never accept source headers, redirects, proxy or retry. */
export function createNativeRecipeRequest(
  bindingInput: unknown,
  resolve: Resolve = (hostname) => lookup(hostname, { all: true }),
  getOnce: Get = get,
) {
  const binding = recipeBinding.parse(bindingInput);
  const tickets = ticketDocumentRoutes(binding);
  const fetchPaths = binding.entryFetchPath ? [binding.entryFetchPath] : binding.documentPaths;
  const paths = new Map(fetchPaths.map((path) => [binding.origin + path, path]));

  const entryUrl = recipeEntryFetchUrl(binding);
  const target = sequenceTargets(binding);
  return async (url: string, { signal, linkedHtmlParent }: RecipeDocumentRequestOptions) => {
    let path = paths.get(url);
    let script = binding.linkedText !== undefined && path === binding.linkedText.documentPath;
    let { hostname } = new URL(binding.origin);
    if (binding.pageSequence && url !== entryUrl) {
      if (inventoryRoute(binding.pageSequence)?.url === url)
        throw new Error("Inventory is not an ordinary recipe GET");
      const format = linkedHtmlParent && target(linkedHtmlParent, url);
      if (!format) throw new Error("Recipe document is outside its registered binding");
      script = format === "text";
      const approved = new URL(url);
      hostname = approved.hostname;
      path = approved.pathname + approved.search;
    }
    if (tickets) {
      const index = tickets.findIndex(({ requestedUrl }) => requestedUrl === url);
      if (index < 0 || (index > 0 && linkedHtmlParent?.url !== tickets[index - 1].url))
        throw new Error("Recipe document is outside its registered binding");
      const approved = new URL(tickets[index].requestedUrl);
      hostname = approved.hostname;
      path = approved.pathname + approved.search;
    }
    if (binding.linkedHtmlChain && url !== entryUrl)
      path =
        linkedHtmlParent && provesProgramHtmlChainLink(binding, linkedHtmlParent, url)
          ? new URL(url).pathname
          : undefined;
    if (binding.linkedHtml && url !== entryUrl) {
      const discovery =
        linkedHtmlParent && (await discoverLiveProgramHtmlChildren(binding, linkedHtmlParent));
      path =
        discovery?.status === "proved" &&
        discovery.roles.some((role) => role.outcome === "approved" && role.url === url)
          ? new URL(url).pathname
          : undefined;
    }
    if (!path) throw new Error("Recipe document is outside its registered binding");
    const address = await resolveRecipeAddress(hostname, signal, resolve);
    return new Promise<Response>((resolveResponse, reject) => {
      // Dial the checked literal (no second DNS answer), but authenticate the configured DNS name.
      const request = getOnce(
        {
          hostname: address.address,
          family: address.family,
          port: 443,
          servername: hostname,
          rejectUnauthorized: true,
          agent: false,
          path,
          signal,
          headers: {
            ...SOURCE_HTTP_HEADERS,
            accept:
              binding.pageSequence && pageLogo(binding.pageSequence.routes, url)
                ? "image/png"
                : script
                  ? "text/javascript,application/javascript"
                  : "text/html,application/xhtml+xml,application/json,application/ld+json",
            "accept-encoding": "identity",
            host: hostname,
          },
        },
        (message) => {
          try {
            resolveResponse(toRecipeResponse(message));
          } catch (error) {
            message.destroy();
            reject(error);
          }
        },
      );
      request.once("error", reject);
      request.once("close", () => reject(new Error("Recipe connection closed before a response")));
    });
  };
}

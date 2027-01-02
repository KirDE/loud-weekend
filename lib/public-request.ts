import type { IncomingMessage } from "node:http";
import { get } from "node:https";
import { pipeline } from "node:stream";
import { createGunzip } from "node:zlib";
import { resolveRecipeAddress } from "./ingestion/recipes/native-transport.ts";
import { SOURCE_HTTP_HEADERS } from "./ingestion/source-http-headers.ts";

export type PublicAnswer = {
  status: number;
  location?: string;
  contentType?: string;
  /** Only with `maxBytes` and status 200. */
  body?: string;
};

async function readBody(message: IncomingMessage, maxBytes: number) {
  const encoding = message.headers["content-encoding"] || "identity";
  if (encoding !== "gzip" && encoding !== "identity") throw new Error("Unknown encoding");
  const decoded = encoding === "gzip" ? pipeline(message, createGunzip(), () => {}) : message;
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of decoded) {
    bytes += chunk.byteLength;
    if (bytes > maxBytes) throw new Error("Answer is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}

/**
 * One GET without cookies, retry or redirect, for an address that a source names. It has 20 seconds.
 * The body is read only up to `maxBytes`, counted after the decompression. A larger one is an error.
 */
export async function requestPublic(
  url: string,
  { maxBytes }: { maxBytes?: number } = {},
): Promise<PublicAnswer> {
  const signal = AbortSignal.timeout(20_000);
  // The sources can name any host: connect only to the public address that was checked.
  const { address, family } = await resolveRecipeAddress(new URL(url).hostname, signal);
  const message = await new Promise<IncomingMessage>((resolve, reject) => {
    get(
      url,
      {
        agent: false,
        signal,
        headers: SOURCE_HTTP_HEADERS,
        lookup: (_host, options, done) =>
          options.all ? done(null, [{ address, family }]) : done(null, address, family),
      },
      resolve,
    ).on("error", reject);
  });
  try {
    const { statusCode: status = 0, headers } = message;
    return {
      status,
      location: headers.location,
      contentType: headers["content-type"],
      body: maxBytes && status === 200 ? await readBody(message, maxBytes) : undefined,
    };
  } finally {
    message.destroy();
  }
}

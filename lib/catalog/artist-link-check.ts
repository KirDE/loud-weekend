import { get } from "node:https";
import { linkNetwork } from "../artist-links.ts";
import { resolveRecipeAddress } from "../ingestion/recipes/native-transport.ts";
import { SOURCE_HTTP_HEADERS } from "../ingestion/source-http-headers.ts";

/** "unknown" is an answer that proves nothing, for example an outage. */
export type LinkAnswer = "works" | "gone" | "foreign" | "unknown";
type Head = { status: number; location?: string };

async function requestHead(url: string): Promise<Head> {
  const signal = AbortSignal.timeout(20_000);
  // The sources can name any host: connect only to the public address that was checked.
  const { address, family } = await resolveRecipeAddress(new URL(url).hostname, signal);
  return new Promise((resolve, reject) => {
    get(
      url,
      {
        agent: false,
        signal,
        headers: SOURCE_HTTP_HEADERS,
        lookup: (_host, options, done) =>
          options.all ? done(null, [{ address, family }]) : done(null, address, family),
      },
      (message) => {
        resolve({ status: message.statusCode!, location: message.headers.location });
        message.destroy();
      },
    ).on("error", reject);
  });
}

function sameSite(url: string, target: URL) {
  const network = linkNetwork(url);
  if (network) return linkNetwork(target.href) === network;
  const site = new URL(url).hostname.replace(/^www\./, "");
  return target.hostname === site || target.hostname.endsWith(`.${site}`);
}

/** Follows the address on its own site. A foreign site is never requested. */
export async function checkArtistLink(url: string, request = requestHead): Promise<LinkAnswer> {
  let current = url;
  for (let requests = 0; requests < 5; requests++) {
    let head: Head;
    try {
      head = await request(current);
    } catch (error) {
      return (error as { code?: string }).code === "ENOTFOUND" ? "gone" : "unknown";
    }
    const { status, location } = head;
    if (status === 404 || status === 410) return "gone";
    if (status >= 500) return "unknown";
    // Many sites refuse automated requests with 401, 403 or 429. The address still exists.
    if (status < 300 || status >= 400) return "works";
    const target = location ? URL.parse(location, current) : null;
    if (!target) return "unknown";
    if (!sameSite(url, target)) return "foreign";
    if (target.protocol !== "https:") return "works";
    current = target.href;
  }
  return "unknown";
}

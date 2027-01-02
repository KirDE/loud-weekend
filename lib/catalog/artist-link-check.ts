import { linkNetwork } from "../artist-links.ts";
import { requestPublic } from "../public-request.ts";

/** "unknown" is an answer that proves nothing, for example an outage. */
export type LinkAnswer = "works" | "gone" | "foreign" | "unknown";

function sameSite(url: string, target: URL) {
  const network = linkNetwork(url);
  if (network) return linkNetwork(target.href) === network;
  const site = new URL(url).hostname.replace(/^www\./, "");
  return target.hostname === site || target.hostname.endsWith(`.${site}`);
}

/** Follows the address on its own site. A foreign site is never requested. */
export async function checkArtistLink(url: string, request = requestPublic): Promise<LinkAnswer> {
  let current = url;
  for (let requests = 0; requests < 5; requests++) {
    let head;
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

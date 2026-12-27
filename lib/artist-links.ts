const networkDomains = {
  Instagram: ["instagram.com"],
  Facebook: ["facebook.com"],
  X: ["x.com", "twitter.com"],
  TikTok: ["tiktok.com"],
  YouTube: ["youtube.com"],
};
export type ArtistNetwork = keyof typeof networkDomains;

/** The stored label of a website. A profile gets the name of its network. */
export const officialSiteLabel = "Official site";

/** The social network of an address. Every other address counts as a website. */
export function linkNetwork(value: string): ArtistNetwork | null {
  let host: string;
  try {
    host = new URL(value).hostname;
  } catch {
    return null;
  }
  for (const [network, domains] of Object.entries(networkDomains))
    if (domains.some((domain) => host === domain || host.endsWith(`.${domain}`)))
      return network as ArtistNetwork;
  return null;
}

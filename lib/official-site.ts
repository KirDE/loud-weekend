type AddressOptions = {
  /** Also accept an `http:` address. */
  http?: boolean;
  /** Refuse a query or a fragment. */
  plain?: boolean;
};

type OfficialSiteOptions = {
  /** The page itself may use `http:`. */
  httpPage?: boolean;
  /** The stored official address may use `http:`. */
  httpOfficial?: boolean;
  /** The page address must not have a query or a fragment. */
  plainPage?: boolean;
  /** The page must be at or below the path of the official address. */
  withinOfficialPath?: boolean;
  /** A review approved this exact page, so an immediate subdomain also counts. */
  reviewedSubdomain?: boolean;
};

function organizerAddress(value: string, { http, plain }: AddressOptions) {
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.port) return undefined;
  if (url.protocol !== "https:" && !(http && url.protocol === "http:")) return undefined;
  if (plain && (url.search || url.hash)) return undefined;
  return url;
}

const hostWithoutWww = (url: URL) => url.hostname.replace(/^www\./, "");

/** The stored form of an organizer host, or undefined if the address cannot identify one. */
export function officialSiteHost(value: string, options: AddressOptions = {}) {
  const url = organizerAddress(value, options);
  return url && hostWithoutWww(url);
}

/** The one rule for whether a page belongs to a festival's official site. */
export function isOnOfficialSite(
  pageUrl: string,
  officialUrl: string,
  options: OfficialSiteOptions = {},
) {
  const page = organizerAddress(pageUrl, { http: options.httpPage, plain: options.plainPage });
  const official = organizerAddress(officialUrl, { http: options.httpOfficial });
  if (!page || !official) return false;
  if (options.withinOfficialPath) {
    const path = official.pathname.replace(/\/$/, "");
    if (page.pathname !== path && !page.pathname.startsWith(`${path}/`)) return false;
  }
  const host = hostWithoutWww(page);
  const officialHost = hostWithoutWww(official);
  if (host === officialHost) return true;
  return (
    !!options.reviewedSubdomain &&
    officialHost.includes(".") &&
    host.slice(host.indexOf(".") + 1) === officialHost
  );
}

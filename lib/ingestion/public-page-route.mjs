import { isIP } from "node:net";

export function publicOrigin(value) {
  const url = URL.parse(value);
  return (
    !!url &&
    url.protocol === "https:" &&
    value === url.origin &&
    !url.port &&
    !isIP(url.hostname.replace(/^\[|\]$/g, "")) &&
    /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(url.hostname) &&
    !/\.(?:local|localhost|internal|onion|lan|home|invalid)$/.test(url.hostname)
  );
}

// Only exact reviewed public GET addresses. No query templates or request data from the guest.
export function publicPagePin(value) {
  if (typeof value !== "string" || value.length > 455) return false;
  const url = URL.parse(value);
  if (
    !url ||
    !publicOrigin(url.origin) ||
    url.origin.length > 255 ||
    value !== url.origin + url.pathname + url.search ||
    url.pathname.length + url.search.length > 200 ||
    !/^\/(?:[A-Za-z0-9_~-][A-Za-z0-9._~-]*(?:\/|$))*$/u.test(url.pathname)
  )
    return false;
  if (!url.search) return true;
  const parts = url.search.slice(1).split("&");
  return (
    parts.length <= 4 &&
    parts.every((part) =>
      /^[A-Za-z][A-Za-z0-9_-]{0,31}=[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/u.test(part),
    ) &&
    new Set(url.searchParams.keys()).size === parts.length
  );
}

export function publicLogoPin(url) {
  return publicPagePin(url) && url.endsWith(".png") && !url.includes("?");
}

// Whenever the reviewed parent occurs in a completed sample, its one approved logo must follow.
export function logoOrderMatches(origin, routes, urls) {
  const route = routes.find((route) => route.logo);
  if (!route) return true;
  const parent = urls.indexOf(origin + route.logo.parentPath);
  const logo = urls.indexOf(route.url);
  return parent < 0 ? logo < 0 : logo > parent;
}

export function pageLogo(routes, url) {
  return routes.find((route) => route.logo && route.url === url)?.logo;
}

export function logoProjection(url, sha256) {
  return JSON.stringify({ url, sha256 });
}

// Route membership alone cannot establish discovery. The worker must also confirm the live parent.
export function pageFormat(origin, routes, url) {
  const fixed = routes.find((rule) =>
    "url" in rule ? rule.url === url : "path" in rule && origin + rule.path === url,
  );
  if (fixed) return fixed.format;
  if (!url.startsWith(origin + "/")) return;
  const [rule] = prefixRoutes(routes, url.slice(origin.length));
  return rule && (rule.format ?? "html");
}

/** Rules for one discovered child. A module script never doubles as an ordinary page. */
export function prefixRoutes(routes, path) {
  const rules = routes.filter(
    (rule) =>
      "prefix" in rule &&
      path.startsWith(rule.prefix) &&
      /^[a-zA-Z0-9][a-zA-Z0-9._~-]*\/?$/u.test(path.slice(rule.prefix.length)) &&
      (rule.format !== "text" || /\.m?js$/u.test(path)),
  );
  const scripts = rules.filter((rule) => rule.format === "text");
  return scripts.length ? scripts : rules;
}

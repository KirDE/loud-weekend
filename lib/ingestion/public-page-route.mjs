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

// Route membership alone cannot establish discovery. The worker must also confirm the live parent.
export function pageFormat(origin, routes, url) {
  const fixed = routes.find((rule) =>
    "url" in rule ? rule.url === url : "path" in rule && origin + rule.path === url,
  );
  if (fixed) return fixed.format;
  if (!url.startsWith(origin + "/")) return;
  const path = url.slice(origin.length);
  return routes.some(
    (rule) =>
      "prefix" in rule &&
      path.startsWith(rule.prefix) &&
      /^[a-zA-Z0-9][a-zA-Z0-9._~-]*\/?$/u.test(path.slice(rule.prefix.length)),
  )
    ? "html"
    : undefined;
}

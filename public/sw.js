/* Loud Weekend public-only service worker. DB catalogue freshness uses its ETag. */
const BASE = new URL(self.registration?.scope ?? self.location.origin).pathname.replace(/\/$/, "");
const CACHE_SCOPE = BASE ? `:${encodeURIComponent(BASE)}` : "";
// Raise this and ?shell= in offline.html with every change of an installed offline file.
const VERSION = 17;
const CACHE_VERSION = `festival-radar-public-v${VERSION}${CACHE_SCOPE}`;
const CATALOG = `${BASE}/api/offline/catalog`;
const TRIP_MODULE = `${BASE}/offline-trips.mjs`;
const TRIP_SHELL_QUERY = `?shell=${VERSION}`;
const MAX_ENTRIES = 80;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// A saved catalogue replaces an answer that takes longer; the request itself may go on up to its own limit.
const CATALOG_WAIT_MS = 4_000;
const CATALOG_TIMEOUT_MS = 30_000;
const OFFLINE_PAGE = `${BASE}/offline.html`;
const PRECACHE = [
  OFFLINE_PAGE,
  TRIP_MODULE,
  `${BASE}/manifest.webmanifest`,
  `${BASE}/icons/icon-192.png`,
  `${BASE}/icons/icon-512.png`,
  `${BASE}/icons/icon-maskable-512.png`,
];

function sameOrigin(url) {
  return url.origin === self.location.origin;
}

function isPrivatePath(pathname) {
  return (
    pathname.startsWith("/api/") ||
    pathname === "/login" ||
    pathname.startsWith("/admin") ||
    pathname.startsWith("/account") ||
    pathname.startsWith("/settings") ||
    pathname.startsWith("/sync") ||
    pathname.startsWith("/share") ||
    pathname.startsWith("/notifications")
  );
}

function isPublicAsset(url) {
  return (
    url.pathname.startsWith("/_next/static/") ||
    url.pathname.startsWith("/icons/") ||
    url.pathname.startsWith("/logos/") ||
    url.pathname === "/manifest.webmanifest"
  );
}

function cacheable(response) {
  if (!response || response.status !== 200 || response.type === "opaque") return false;
  const control = response.headers.get("cache-control") || "";
  return !/no-store|private/i.test(control) && !response.headers.has("set-cookie");
}

async function stamped(response) {
  const headers = new Headers(response.headers);
  headers.set("x-festival-radar-cached-at", String(Date.now()));
  return new Response(await response.clone().blob(), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function freshCached(cache, request) {
  const response = await cache.match(request);
  if (!response) return undefined;
  const storedAt = Number(response.headers.get("x-festival-radar-cached-at"));
  if (!storedAt || Date.now() - storedAt > MAX_AGE_MS) {
    await cache.delete(request);
    return undefined;
  }
  return response;
}

async function trim(cache) {
  // Keep the installed shell and its modules usable when browsing fills the asset cache.
  const pinned = new Set(
    [...PRECACHE, CATALOG].map((path) => new URL(path, self.location.origin).href),
  );
  const keys = await cache.keys();
  const evictable = keys.filter(
    (key) => !pinned.has(new URL(key.url ?? key, self.location.origin).href),
  );
  for (const key of evictable.slice(0, Math.max(0, keys.length - MAX_ENTRIES)))
    await cache.delete(key);
}

// A proxy that compresses the body weakens its ETag. The digest inside still names the same revision.
const catalogTag = (response) => (response.headers.get("etag") || "").replace(/^W\//, "");

function publicCatalogHeaders(response) {
  const control = response.headers.get("cache-control") || "";
  const revision = response.headers.get("x-catalog-revision");
  const vary = response.headers.get("vary") || "";
  return (
    /(?:^|,)\s*public\s*(?:,|$)/i.test(control) &&
    !/no-store|private/i.test(control) &&
    !response.headers.has("set-cookie") &&
    !/(?:^|,)\s*(?:\*|cookie|authorization)\s*(?:,|$)/i.test(vary) &&
    !response.redirected &&
    response.type !== "opaque" &&
    /^[a-f0-9]{64}$/.test(revision || "") &&
    catalogTag(response) === `"${revision}"`
  );
}

function hasFields(value, fields) {
  return (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === fields.length &&
    fields.every((field) => Object.hasOwn(value, field))
  );
}

const catalogDate = (value) =>
  typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString().slice(0, 10) === value;
const catalogText = (value) => typeof value === "string" && value.trim().length > 0;

function catalogTimeZone(value, validTimeZones) {
  if (!catalogText(value)) return false;
  if (validTimeZones.has(value)) return true;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    validTimeZones.add(value);
    return true;
  } catch {
    return false;
  }
}

function catalogPerformance(row, validTimeZones) {
  return (
    hasFields(row, ["date", "stage", "start", "artist", "timeZone", "status"]) &&
    catalogDate(row.date) &&
    catalogText(row.stage) &&
    catalogText(row.artist) &&
    catalogTimeZone(row.timeZone, validTimeZones) &&
    typeof row.start === "string" &&
    /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(row.start) &&
    (row.status === "scheduled" || row.status === "cancelled")
  );
}

// A set before 06:00 belongs to the previous festival day, as in lib/timetables.ts.
function festivalDay({ date, start }) {
  const night = start < "06:00" ? 86_400_000 : 0;
  return new Date(Date.parse(date) - night).toISOString().slice(0, 10);
}

function catalogFestival(row, validTimeZones) {
  return (
    hasFields(row, ["slug", "name", "startDate", "endDate", "timetable"]) &&
    typeof row.slug === "string" &&
    /^[a-z0-9-]+$/.test(row.slug) &&
    catalogText(row.name) &&
    (row.startDate === null || catalogDate(row.startDate)) &&
    (row.endDate === null || catalogDate(row.endDate)) &&
    (row.startDate === null || row.endDate === null || row.startDate <= row.endDate) &&
    Array.isArray(row.timetable) &&
    row.timetable.every(
      (performance) =>
        catalogPerformance(performance, validTimeZones) &&
        (row.startDate === null || row.startDate <= festivalDay(performance)) &&
        (row.endDate === null || festivalDay(performance) <= row.endDate),
    )
  );
}

function validCatalog(body) {
  // Only persist the known public projection, never extra response fields.
  const validTimeZones = new Set();
  if (
    !hasFields(body, [
      "schemaVersion",
      "dataVersion",
      "editionYear",
      "generatedAt",
      "timetableStatus",
      "festivals",
    ]) ||
    body.schemaVersion !== 1 ||
    !Number.isInteger(body.editionYear) ||
    body.editionYear < 1000 ||
    body.editionYear > 9999 ||
    body.dataVersion !== `festivals-${body.editionYear}-v1` ||
    body.generatedAt !== null ||
    !Array.isArray(body.festivals) ||
    !body.festivals.every((festival) => catalogFestival(festival, validTimeZones))
  )
    return false;
  if (new Set(body.festivals.map(({ slug }) => slug)).size !== body.festivals.length) return false;
  const hasTimetable = body.festivals.some((festival) => festival.timetable.length);
  return body.timetableStatus === (hasTimetable ? "published" : "not-published");
}

async function usableCatalog(response) {
  if (
    !response ||
    response.status !== 200 ||
    !publicCatalogHeaders(response) ||
    !/^application\/json(?:;|$)/i.test(response.headers.get("content-type") || "")
  )
    return false;
  try {
    return validCatalog(await response.clone().json());
  } catch {
    return false;
  }
}

// Keep cache mutations ordered without making one network request wait for another.
let catalogCacheWork = Promise.resolve();
let nextCatalogRequest = 0;
let lastCachedRequest = 0;

function accessCatalogCache(operation) {
  const result = catalogCacheWork.then(operation);
  catalogCacheWork = result.catch(() => undefined);
  return result;
}

async function readCachedCatalog(cache) {
  const candidate = await freshCached(cache, CATALOG);
  if (await usableCatalog(candidate)) return candidate;
  if (candidate) await cache.delete(CATALOG);
  return undefined;
}

// The status still reports the failed refresh; the header says that the body is the saved copy.
function staleCatalog(cached, status) {
  const headers = new Headers(cached.headers);
  headers.set("Cache-Control", "no-store");
  headers.set("X-Catalog-Stale", "1");
  return new Response(cached.body, { status, headers });
}

async function catalogResponse() {
  const order = ++nextCatalogRequest;
  // Cache Storage may be unavailable (quota/privacy settings). First fetch must still work.
  const cache = await caches.open(CACHE_VERSION).catch(() => undefined);
  const cached = cache
    ? await accessCatalogCache(() => readCachedCatalog(cache)).catch(() => undefined)
    : undefined;
  // Next's trailingSlash configuration redirects the bare API path. Fetch its canonical URL.
  const request = (etag) =>
    new Request(new URL(`${CATALOG}/`, self.location.origin), {
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      headers: { Accept: "application/json", ...(etag ? { "If-None-Match": etag } : {}) },
      signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
    });
  const save = async (response) => {
    if (!cache) return response;
    return accessCatalogCache(async () => {
      // An earlier 304 only describes the body used for that request, not the newer cache entry.
      if (order < lastCachedRequest) return (await readCachedCatalog(cache)) ?? response;
      const copy = await stamped(response);
      await cache.put(CATALOG, copy.clone());
      lastCachedRequest = order;
      await trim(cache);
      // The stamp tells the page that this body is stored.
      return copy;
    }).catch(() => response);
  };
  const savedCopy = async (status) => {
    // A newer request may have refreshed the cache while this one was pending.
    if (cache && order < lastCachedRequest) {
      const latest = await accessCatalogCache(() => readCachedCatalog(cache)).catch(
        () => undefined,
      );
      if (latest) return latest;
    }
    return cached && staleCatalog(cached, status);
  };
  let response;
  try {
    response = await fetch(request(cached?.headers.get("etag")));
    if (response.status === 304) {
      if (cached && publicCatalogHeaders(response) && catalogTag(response) === catalogTag(cached))
        return save(cached);
      // Never expose a bodyless 304 to JSON consumers or accept a mismatched revision.
      response = await fetch(request());
    }
  } catch (error) {
    const copy = await savedCopy(200);
    if (copy) return copy;
    throw error;
  }
  if (await usableCatalog(response)) return save(response);
  const unusable = response.ok || response.status === 304;
  const copy = await savedCopy(unusable ? 502 : response.status);
  if (copy) return copy;
  if (unusable) {
    return new Response(null, { status: 502, headers: { "Cache-Control": "no-store" } });
  }
  return response;
}

// A stalled connection must not hide a saved catalogue. A late answer is still saved for the next request.
async function promptCatalogResponse(event) {
  const askedAt = Date.now();
  const refresh = catalogResponse();
  let timer;
  const limit = new Promise((resolve) => {
    timer = setTimeout(resolve, CATALOG_WAIT_MS);
  });
  const response = await Promise.race([refresh, limit]).finally(() => clearTimeout(timer));
  if (response) return response;
  const cached = await caches
    .open(CACHE_VERSION)
    .then((cache) => accessCatalogCache(() => readCachedCatalog(cache)))
    .catch(() => undefined);
  if (!cached) return refresh;
  event.waitUntil(refresh.catch(() => undefined));
  // Another request may have checked this copy in the meantime.
  const checkedAt = Number(cached.headers.get("x-festival-radar-cached-at"));
  return checkedAt >= askedAt ? cached : staleCatalog(cached, 200);
}

async function offlineShell() {
  const cache = await caches.open(CACHE_VERSION);
  const page = await cache.match(OFFLINE_PAGE);
  return cacheable(page) ? page : undefined;
}

async function precache(cache) {
  await Promise.all(
    PRECACHE.map(async (url) => {
      const response = await fetch(url, { cache: "reload" });
      if (!cacheable(response))
        throw new Error(`Unable to precache ${url}: HTTP ${response.status}`);
      await cache.put(url, await stamped(response));
    }),
  );
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_VERSION)
      .then(precache)
      // DB unavailability must not prevent the existing static offline shell installing.
      .then(() => catalogResponse().catch(() => undefined))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter(
              (key) =>
                key !== CACHE_VERSION &&
                /^festival-radar-public-v\d+/.test(key) &&
                key.replace(/^festival-radar-public-v\d+/, "") === CACHE_SCOPE,
            )
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (!sameOrigin(url) || (BASE && !url.pathname.startsWith(BASE + "/"))) return;
  const localPath = url.pathname.slice(BASE.length);
  if (url.pathname === TRIP_MODULE && (!url.search || url.search === TRIP_SHELL_QUERY)) {
    event.respondWith(
      caches
        .open(CACHE_VERSION)
        .then((cache) => cache.match(TRIP_MODULE))
        .catch(() => undefined)
        .then((cached) => cached ?? fetch(request)),
    );
    return;
  }
  if (
    (url.pathname === CATALOG || url.pathname === `${CATALOG}/`) &&
    !url.search &&
    request.mode !== "navigate" &&
    !request.headers?.has("authorization") &&
    !request.headers?.has("cookie")
  ) {
    event.respondWith(promptCatalogResponse(event));
    return;
  }
  if (isPrivatePath(localPath)) return;

  if (request.mode === "navigate") {
    event.respondWith(
      url.pathname === OFFLINE_PAGE
        ? offlineShell()
            .catch(() => undefined)
            .then((page) => page ?? fetch(request))
        : fetch(request).catch(async () => (await offlineShell()) ?? Response.error()),
    );
    return;
  }

  if (!isPublicAsset({ pathname: localPath })) return;
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_VERSION).catch(() => undefined);
      const cached = cache && (await freshCached(cache, request).catch(() => undefined));
      if (cached) return cached;
      const response = await fetch(request);
      if (cache && cacheable(response)) {
        try {
          await cache.put(request, await stamped(response));
          await trim(cache);
        } catch {
          /* Use the successful network response even when cache storage fails. */
        }
      }
      return response;
    })(),
  );
});

self.addEventListener("push", (event) => {
  let message = {};
  try {
    message = event.data.json();
  } catch {
    // Browsers require a visible notification for every push, even for an unreadable one.
  }
  event.waitUntil(
    self.registration.showNotification(message.title || "Loud Weekend", {
      body: message.body,
      icon: `${BASE}/icons/icon-192.png`,
      // A repeated message replaces the first one.
      tag: message.id,
      data: { url: message.url, settings: message.settings?.url },
      actions: message.settings ? [{ action: "settings", title: message.settings.label }] : [],
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const fallback = new URL(`${BASE}/announcements/`, self.location.origin);
  const { url, settings } = event.notification.data ?? {};
  const link = event.action === "settings" ? settings : url;
  const requested = URL.canParse(link) ? new URL(link) : fallback;
  const target = sameOrigin(requested) ? requested.href : fallback.href;
  event.waitUntil(
    self.clients
      .matchAll({ type: "window" })
      .then((windows) => windows.find((client) => client.url === target))
      .then((open) => (open ? open.focus() : self.clients.openWindow(target))),
  );
});

// Intentionally available only for deterministic VM tests; ignored by browsers.
if (typeof module !== "undefined")
  module.exports = { sameOrigin, isPrivatePath, isPublicAsset, cacheable };

# DB offline catalogue prerequisite (#210 phase 5)

`GET /api/offline/catalog` is public and always reads the current edition of every
festival from the database, also when the editions have different years. Editions with an
approved pause are left out. The response keeps the existing `schemaVersion: 1` envelope and
festival brief (`slug`, `name`, dates, timetable), with all current festivals
rather than the static sample. Missing dates are `null`; absent timetables are
empty arrays. A timetable row needs a stored time zone, source URL and observation
time to appear. The response exposes date, stage, start, artist, the recorded time
zone and scheduled/cancelled status, not the source URL, observation time,
internal IDs, profiles, playlists or account data. The service-worker upgrade
evicts catalogue copies made before this evidence requirement.

`editionYear` is the newest year among the current editions; other festivals in the same
response can still be on an earlier year. Entries have no year of their own, because installed
service workers refuse additional fields. If a festival has two current editions, only the newer
one is included, because the workers also refuse a festival that appears twice.
`dataVersion` identifies the existing format, not freshness. `generatedAt` is
`null`: this live deterministic representation has no build timestamp.
`timetableStatus` is `published` if any included festival has timetable entries,
otherwise `not-published`; this does not claim every timetable is complete.

Festivals and timetable entries have deterministic ordering. `X-Catalog-Revision`
is SHA-256 of the exact UTF-8 JSON response bytes; the strong `ETag` quotes that
same digest. Neither source timestamps nor deployment commits contribute to it.
Successful responses require revalidation (`public, max-age=0, must-revalidate,
no-transform`). Matching `If-None-Match` (including weak tags, lists and `*`)
returns a bodyless 304 only after a successful fresh DB read. Missing current
editions or DB errors return a bodyless 503 with `Cache-Control: no-store`
and no validator. There is no file fallback or retained process snapshot.

## Revision-aware client cache (#210 phase 5)

The public service worker now warms this endpoint during installation (best
effort) and refreshes it when the app opens after worker readiness. The offline
page reads the same endpoint and renders festival briefs and timetable entries
as text. With Next's `trailingSlash` configuration, network requests use
`/api/offline/catalog/`; the worker accepts only that exact path and its bare
alias, with no query string, and stores one canonical cache entry.

Requests omit credentials and do not forward caller headers. Requests with
explicit Authorization/Cookie headers are not intercepted; other APIs remain
excluded. Only successful JSON with the expected envelope, an explicit public
cache directive and matching revision/ETag headers is saved. The production proxy
compresses the body and turns the strong `ETag` into a weak one (`W/"…"`), while
its bodyless 304 stays strong. The worker therefore compares the quoted digest and
ignores the `W/` prefix. Private, no-store, cookie-setting, auth-varying and
redirected responses cannot populate the cache.

Each read tries the network. `If-None-Match` is sent only with a usable saved
body. A matching public 304 returns that body as a 200 and renews its retention
stamp. An unexpected/mismatched 304 retries once without a validator; a second
304 or an unusable 200 becomes an uncacheable 502, so a 502 seen in the page can
come from the worker instead of the origin. A changed 200 replaces both body and
validator. A failed refresh never changes the saved copy.
It can return only a previously validated public body, subject to the existing
seven-day retention limit, marked with `X-Catalog-Stale: 1`. Network failures
return it as a 200; HTTP errors keep their error status and carry it as the body.
Cache Storage failures do not prevent a successful initial network read.

A stalled connection counts as a failed refresh after four seconds if a usable copy exists:
the page gets the marked copy, and the request goes on in the background. A late answer is
saved and appears at the next load. Without a copy the page waits for the answer. Every
catalogue request ends after 30 seconds.

Installation precaches only the offline HTML shell, its module, manifest and icons; no
static JSON snapshot is shipped or required. DB failure does not block shell installation.
The worker serves `/offline.html` and `offline-trips.mjs` from the device without asking the
network, so a changed file reaches installed devices only with a new worker version. Raise
`VERSION` in `public/sw.js` and `?shell=` in `public/offline.html` together, then record the
new version and digest in `tests/offline-worker-version.test.mjs`, which fails until then.

The offline page shows a marked copy as possibly outdated, with the time of the last
successful check. Without a copy it says either that the device is offline and has
nothing saved, or that the download failed. In these three cases a button loads the
catalogue again. The page calls the data saved only if the response has the worker's
`X-Festival-Radar-Cached-At` stamp. Otherwise, for example without a service worker or with
full storage, it shows the data and says that they were not saved.

Individually saved trips do not depend on this request. If the update of a trip returns 404,
the saved trip stays and the page says that the edition is no longer published. Every other
failure keeps the general download message. Other pages still ask the network first; their
navigation failure uses only this worker's public offline shell, never arbitrary caches or
account pages.
No timers, live Git reads, DB/API changes or scheduled operations are added.

Client checks: `node --test tests/service-worker.test.mjs tests/offline-page.test.mjs
tests/offline-worker-version.test.mjs`,
`node --import tsx --test tests/offline-catalog-refresh.test.mjs` for the route behind a
compressing proxy and a stalled connection, and `npx playwright test
tests/e2e/offline-catalog-refresh.spec.mjs tests/e2e/offline-stalled-network.spec.mjs`
for the same in a browser.

Run unit checks with `node --import tsx --test tests/offline-catalog.test.mjs`.
Run migration/seed parity and rollback-only DB mutation checks with
`node --import tsx --test tests/offline-catalog.e2e.test.ts` against an **already
migrated and backfilled local disposable test/integration database**. The test
does not reseed or clear the DB and refuses remote/ambiguous DB URLs.

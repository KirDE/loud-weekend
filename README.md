# Loud Weekend

Loud Weekend is a public discovery app for European rock and metal festivals,
with dates, lineups, official ticket links, artist pages, playlists and setlists.
It also contains the playlist-generation engine that seeds listening links from
recent setlist.fm songs and streaming-platform catalogue matches.

See [the product status and gap inventory](docs/product-status.md) for the
deployed function set and the production-verified gaps against the original
concept.

[loudweekend.eu](https://loudweekend.eu) runs as a server application: a Next.js site,
PostgreSQL for the catalogue and the user accounts, and an importer that reads the
official festival pages.

To send a change, start with [CONTRIBUTING.md](CONTRIBUTING.md). It links to the binding rules and the required checks.

## Automation boundary

GitHub Actions is restricted to **Quality** (offline tests, type checks and build),
**Deploy production** and **Public pages**, the
[read-only page check](docs/production-deployment.md#page-check-after-a-release) of a
release. There are no scheduled or manually dispatched runtime
workflows. Import, source monitoring, artist enrichment, playlist queues,
notification dispatch and analytics retention run on the application server.
Historical runbooks describing GitHub operational dispatch are superseded by
[this boundary](docs/runtime-ownership.md).

## Web app

To run the site locally, install the Node.js version from `.node-version` and Docker, then start a disposable
PostgreSQL 16 and fill it with synthetic festivals:

```bash
docker run -d --name loud-weekend-db -p 127.0.0.1:5432:5432 -e POSTGRES_USER=festival \
  -e POSTGRES_PASSWORD=festival -e POSTGRES_DB=festival_integration postgres:16-alpine
npm ci
cp .env.example .env
npx prisma migrate deploy
npm run test:seed
npm run dev
```

Open <http://localhost:3000/>. Without Docker, create the same role, and the database owned by it, on a local
PostgreSQL 16. The catalogue pages answer with HTTP 500 until the database is migrated and seeded.

Production build:

```bash
npm run typecheck
npm run test:data
npm run build
```

Run the route-level integration suite against an isolated PostgreSQL database
after applying the migrations:

```bash
DATABASE_URL=postgresql://festival:festival@127.0.0.1:5432/festival_integration \
  npx prisma migrate deploy
DATABASE_URL=postgresql://festival:festival@127.0.0.1:5432/festival_integration \
  npm run test:integration
```

The suite resets only the database named by `DATABASE_URL`, starts a local
Next.js server, and mocks Spotify OAuth and Web API traffic. Never point it at
a shared or production database. The CI integration job provisions its own
fresh PostgreSQL 16 service before running this required check.

Quality runs parallel code, fixture, integration, release and browser checks; see
[Code quality](docs/code-quality.md) for what each job covers. The required
`test-and-build` check succeeds only when every job passes. The browser job runs smoke tests in
the official Playwright 1.66.1 Noble image, pinned by digest. Browsers and OS libraries are preinstalled,
so no APT or `playwright install` step is needed. The supported
Node runtime from `.node-version` is mounted into the image rather than using
its default Node. Host networking preserves the strict loopback-only test DB
guards. Update the image tag/digest and `PLAYWRIGHT_IMAGE_VERSION` together with
the lockfile's Playwright version; the browser runner rejects mismatches.

The account API uses 30-day opaque, hashed database sessions in an HTTP-only
cookie. New accounts can use either a password or a discoverable WebAuthn
passkey; passkey ceremonies require user verification, bind challenges to the
configured `APP_URL` relying party, and expire after five minutes.
`PUT /api/sync/{favorites|collections|saved-filters|plans}` provides
optimistic concurrency through a required revision number; stale writes return
409 and bodies above 512 KB return 413.
Plans can be shared using expiring, unguessable links via `/api/share`.
Authenticated users can connect Spotify at `/api/spotify/connect`; refresh
tokens are encrypted at rest using `AUTH_SECRET`, and `/api/spotify/sync`
imports their owned/followed playlists into the collections sync document.

Production runs as a Next.js standalone server behind Apache, managed by
systemd, with PostgreSQL-backed account APIs. The deploy workflow packages the
exact `main` commit together with the supported Node.js 26 runtime, waits until
Quality has passed for it, runs `prisma migrate deploy`, atomically switches the
`/opt/festival-radar/current` symlink, and restores the previous release if the
database-aware health check fails. The public deployed revision is available
from `/api/health/deployment/`.

The GitHub `production` environment must define the secrets `DEPLOY_HOST`, `DEPLOY_PORT`,
`DEPLOY_SSH_KEY`, `DEPLOY_KNOWN_HOSTS`, `DATABASE_URL`, `AUTH_SECRET`, `APP_URL`,
`ADMIN_EMAILS`, `INTERNAL_API_SECRET`, `ANALYTICS_OPERATOR_TOKEN`, `ANALYTICS_RETENTION_TOKEN`,
`SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET`, `SPOTIFY_REFRESH_TOKEN` and `SETLIST_API_KEY`.
Runtime values are written to a root-owned mode-0600 environment file on the server and
are never committed or printed. The deployment key belongs to an
[unprivileged account](docs/production-deployment.md), not to root.
Provision the initial least-privilege PostgreSQL database and role once on the
server. The script asks for the generated password, or reads one line from
standard input. Never put the password on the command line: other local accounts,
the shell history and the sudo log would see it.

```bash
sudo bash scripts/deploy/bootstrap-postgres.sh
```

Store the resulting connection string as the protected `DATABASE_URL` secret.
The bootstrap is idempotent; subsequent schema updates are applied by the
checked-in Prisma migrations.

The catalogue, source configuration, [logo bytes](docs/db-logo-serving.md), and operational progress live in
PostgreSQL. Live catalogue files and one-off Git import/backfill commands have
been retired. Collection jobs require database-backed input; database failures
fail closed. Source parsers are recipes stored in PostgreSQL. The test suite holds
only small synthetic fixtures and shortened copies of official pages.

For a migrated **local disposable test/integration database**, `npm run test:seed`
resets the test catalogue to synthetic browser-test content. It reads `DATABASE_URL` from the environment or
`.env` and refuses a remote host or a database name without `test` or `integration`. Importer tests leave
recipe drafts that block the seed; run `npx prisma migrate reset --force` first in that case. This helper
is not packaged in releases and must never be used for production. Production packaging always uses the
database-owned runtime; see [runtime ownership](docs/runtime-ownership.md).

A server timer starts festival ingestion ten minutes after the previous run has ended.
Each run checks at most one due source. Every source stores its own regular interval:
one day, three days, one week or, for archived sources, 30 days.
Production runs persist candidates, evidence, diffs, publications, and playlist
refresh requests transactionally in PostgreSQL. Destructive, ambiguous, and
date changes remain `review_required` and never auto-publish.

Stage schedules use a separate provenance-aware reviewed import because official
running orders are often published later and change rapidly. See
[`docs/timetables.md`](docs/timetables.md) for validation, conflict handling,
cancellations, timezone rules and the atomic import procedure.

## Privacy analytics

Set `NEXT_PUBLIC_ANALYTICS_ENDPOINT=/api/analytics/page-view/` in the production
build and provide a random `ANALYTICS_OPERATOR_TOKEN` only to operators. Optional
analytics are off by default. Once a visitor opts in using the footer setting,
the browser can send page views on loads and distinct client-side routes, with
no retroactive send for the current page when consent is granted. Withdrawal
stops future sends, and DNT or Global Privacy Control override consent.
The page-view payload contains only the pathname and locale, with no cookies,
identifier, referrer, query string or URL fragment. See the
[privacy data inventory](docs/privacy-data-inventory.md) for rollout conditions.

The receiver stores only daily `path`/`locale` counters in PostgreSQL. Each page of
the site has its own counters; all other reported paths are counted as `/other/`. Set
`ANALYTICS_RETENTION_DAYS` (90 by default) and configure the dedicated
`ANALYTICS_RETENTION_TOKEN` used by the daily production retention systemd timer.
The server-local runner invokes `/api/analytics/prune/`; database credentials remain
inside production. Each release installs exact nginx locations for both
`/api/analytics/page-view` spellings. Those locations disable access logging,
proxy directly to the loopback application, and remove client-address forwarding
so IP addresses are not retained outside this schema. Operators can
verify accepted counts without visitor data:

```bash
curl -fsS -H @- <<<"Authorization: Bearer $ANALYTICS_OPERATOR_TOKEN" \
  "https://loudweekend.eu/api/analytics/page-view/?days=7"
```

The response contains only the time window, total views and aggregate rows.
Production verification is complete when a test page view returns HTTP 204,
the total increments once after one route transition, and the database has no
analytics rows older than the configured retention window. Record the current
line counts of both Plesk proxy access logs, submit uniquely marked requests to
the endpoint with and without the trailing slash, then confirm neither marker
nor a new analytics request line appears while an ordinary control request is
still logged.

## Main scripts

- `scripts/spotify_gmm_2026/spotify_auth.py` - Spotify OAuth token loading and refresh.
- `scripts/spotify_gmm_2026/init_spotify_auth.py` - exchanges a Spotify callback `code` for local tokens or refreshes the token file.
- `scripts/spotify_gmm_2026/init_youtube_music_auth.py` - starts YouTube Music OAuth device-flow and saves local tokens.

## Setup

Copy `.env.example` to `.env` and fill the required values:

```bash
SPOTIFY_CLIENT_ID=...
SPOTIFY_CLIENT_SECRET=...
SETLIST_API_KEY=...
```

Then export the variables before running the scripts.

Spotify tokens are stored locally in `tmp/spotify_tokens.json` by default and are intentionally ignored by git.

## Auth

Use a Spotify authorization URL with the scopes:

```text
playlist-modify-public playlist-modify-private ugc-image-upload
```

The worker needs `ugc-image-upload` only for [playlist covers](docs/playlist-provider-workers.md#covers).
After approving access, pass the callback `code` to:

```bash
python3 scripts/spotify_gmm_2026/init_spotify_auth.py "<code>"
```

## YouTube Music auth

YouTube Music credentials are read from `/home/openclaw/.openclaw/credentials/youtube-music.json` by default:

```json
{
  "api_key": "...",
  "client_id": "...",
  "client_secret": "..."
}
```

Use an OAuth client of type `TVs and Limited Input devices` from a project where YouTube Data API v3 is enabled. Then start device-flow auth:

```bash
python3 scripts/spotify_gmm_2026/init_youtube_music_auth.py
```

The token is saved privately to `/home/openclaw/.openclaw/credentials/youtube-music-oauth.json`.

## Playlist publication

Production playlist work is driven by the database queue on the application
server, not by GitHub Actions. Provider bindings, plans and resumable publication
state are stored in PostgreSQL. Credentials remain in the protected server
runtime configuration. See [playlist provider workers](docs/playlist-provider-workers.md)
for the Spotify and YouTube workers, the YouTube quota and reconciliation.

### Language preferences

Selecting EN/DE/RU updates the UI and `html lang` in place: pathname, query
and hash stay unchanged. The choice is saved in localStorage and a benign
first-party `festival-radar-language` preference cookie (one year, SameSite=Lax,
Secure on HTTPS; no identity or tracking value). Blocked storage or cookies are
handled independently. Bare routes use the cookie for server-rendered UI;
cookie-dependent documents are private/no-store (the proxy requests a Cookie
Vary header, which Next.js may replace with its own Vary set). The proxy
sets no preference cookie and excludes APIs as before; auth cookies are unchanged.

Existing `/en/`, `/de/`, `/ru/` routes, metadata, canonicals/hreflang, sitemap,
manifests and offline/share paths are retained. Fresh direct links use their URL
locale. A saved choice wins for client UI after hydration, including on prefixed
reloads; prefixed SSR metadata and server-only content still follow the URL
locale. Changing language does not refresh server-only content or metadata.

Regression coverage: `tests/admin-language.test.mjs`,
`tests/language-preference.test.ts` and `tests/e2e/language-preference.spec.mjs`.
Run `npx playwright test --config playwright.preference.config.mjs` for the
browser tests marked `[no-db]`, which need no catalogue or account database;
planner/admin browser coverage uses the existing disposable-database E2E setup.

### Prisma 7 release contract

CLI, client and PostgreSQL adapter move together (7.10.1). CLI commands read
`prisma.config.ts` (including `.env`); generation needs no database connection,
while migrations require `DATABASE_URL`. All application, maintenance and test
clients use `lib/prisma-client.mjs`; explicit `url` overrides are never replaced
by the process environment. The URL's `schema` selects the Prisma namespace.
The pg pool defaults to 10 connections and a 10-second acquisition/connect
timeout; `connection_limit`, `pool_timeout` (or `connect_timeout` when no pool
timeout is set) override these. pg has one shared acquisition/connect timeout,
not Prisma 6's two independent settings. Each client owns its adapter pool and
`$disconnect()` closes it; interactive transaction options remain unchanged.

Before deployment, Quality extracts the real archive, installs production-only
dependencies, runs its bundled Prisma generation/migrations, and executes
`scripts/deploy/check-prisma-release.mjs` (query, timestamp and rollback checks).
The installer runs the same CLI commands from the extracted release root, where
`prisma.config.ts` is packaged. The existing
failed-health rollback test verifies release selection and environment restoration.
Never run `migrate reset` on production; disposable integration DBs only.

### Verified artist aliases

`Artist.aliases` is the persistent PostgreSQL source of alternate artist names.
Import comparison and catalogue publication use the same collision-checked index
across **all** artists, including archived artists. Aliases reuse the existing
artist ID and canonical display name; they do not merge records or trigger
playlist/provider work. Duplicate identities, conflicting aliases and real
removals retain review gates. Source text cannot register arbitrary new aliases.

After independently verifying that a spelling belongs to the same artist, add it
with an explicit evidence reference (repeat `--alias` for multiple names):

```sh
npm run artists:add-alias -- --slug=hanabie --alias=Hanabie --actor=operator --evidence=https://official.example/artist
```

This command updates only that artist's aliases and an atomic audit entry. It is
idempotent and rejects canonical-name or alias collisions. The existing array
column requires no schema migration. Subsequent imports load these aliases from
the database, not from a hard-coded festival-specific name list.

#### Names that nearly match

A new name can differ from a stored artist, or from another new name on the same bill,
only in accents, punctuation, spaces, `&` or `and`, or the form of `featuring`. It is
then not published automatically. The whole check waits with a reason that names both
spellings, and a line-up change by an administrator is refused with the same reason.

List such names that are already in the catalogue. This only reads:

```sh
npm run artists:near-names
```

The next steps are for a new name that waits. To join two stored records, see
[Two records for one act](#two-records-for-one-act).
If both names mean one act, add the new spelling as an alias. If official evidence
shows two acts, give the new name its own artist record. Repeat `--separate-from`
for every slug that the command asks for:

```sh
npm run artists:near-names -- --name="Ash and Ember" --separate-from=ash-ember --actor=operator --evidence=https://official.example/artist
```

This writes one artist and one audit entry. If its address is taken, the new one
ends with a number. The next check of the source finds the exact name and handles
the whole bill as usual. The operation `recheckSource` makes that check at once. For two new names on one bill, add both, the first one
without `--separate-from`. An act with and without its guest is not a near match.
Compare such names by hand.

#### Two records for one act

Join two stored records only after a reviewer has confirmed from official evidence
that they are one act. `--from` is the record that goes, `--into` the one that stays:

```sh
npm run artists:join -- --from=ash-and-ember --into=ash-ember --actor=operator --evidence=https://official.example/artist
```

This only shows what would change. Add `--apply` to do it. One transaction then

- moves the line-ups, days, timetable rows, follows, identities and links. If both records
  are on one bill, the act stays there once, with the better billing;
- adds the old names as aliases, so later imports find the artist;
- keeps origin, genres, biography and picture of the record that stays, and fills the empty ones;
- redirects the old address and keeps saved favourites and past announcements working;
- writes the audit entry `artist.join` with everything both records had before.

It creates no alert and no playlist job. The command refuses two records with different
IDs at one provider, a name that a third artist owns, different days at one festival, different
reviewed song rules for the same scope, and open changes in the admin console. Settle these first.

A line-up that is reviewed by [official act paths](docs/openclaw-lineup-review.md#openclaw-host)
needs a second step. It stays blocked with `rosterIdentityNotEstablished` until the
separate act has a linked identity or an administrator has added it to the line-up.
The next check then offers the other additions.

## Licence

The code and the documentation of this repository are available under the [MIT licence](LICENSE).

The licence does not cover material of other owners. It keeps its own terms:

- names, logos and other marks of festivals and artists, also where the site stores or shows them
- texts, pictures, set lists and playlists from official festival pages, artists and music services
- the fonts Archivo Black and DM Sans, which the build downloads from Google Fonts (SIL Open Font License)
- the map data and map libraries listed in [public/map-licenses.txt](public/map-licenses.txt)
- the GeoNames data for the place search (CC BY 4.0, see [origin search](docs/origin-search.md))
- the packages that npm and pip install

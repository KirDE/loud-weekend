# Sitemap and indexing checks

`npm run test:routes` runs a production-build smoke test against the seeded
database. After an approved release, run `node scripts/check-indexing.mjs`
from an installed checkout to check the public site without credentials. It
checks the default robots group and sitemap reference, XML structure, unique
canonical URLs in supported public route classes, and non-future modification
dates. No URL may name a language, and an old address with one must lead to the
page without it in one permanent redirect. The checker tests Googlebot, Bingbot and OAI-SearchBot access to every URL in the
sitemap against the fetched robots.txt rules, but requests HTML only for a
bounded sample. The HTML request uses Next.js's non-streaming metadata mode
and checks that the canonical link is in the document head. A
redirect, error document or incomplete response is a
failed check, not evidence that indexing is healthy. On the public origin the
checker also verifies HTTP/www and legacy-host redirects without following them.
HTTP/www must use permanent redirects. The legacy host may use temporary
redirects during the approved migration; both schemes must preserve the exact
path and query and point directly at the HTTPS apex. The loopback test mode
does not contact the public aliases. Update the checker when
intentionally adding a new sitemap route class.

`lastmod` comes from published changes to fields shown on the corresponding
page, or the persisted edition snapshot shown on an edition dossier. Directory
and artist-appearance dates reflect their currently displayed records and
relevant fields only. The edition ledger does not identify removed directory
members, individual lineup additions/removals, or all artist-only changes:
those events are not reconstructed from observation times, imports, or generic
database timestamps. Pages without supporting modification evidence omit
`lastmod`. Source checks and the time a sitemap was generated are not updates.

## Page metadata

Each indexable page declares its own canonical URL. The root layout sets none, because every page
without one would then name the home page. Link previews repeat the page's title and description
unless the page sets its own `openGraph` values, so the root layout must not set preview text.
A page without a description uses the localized site description from `app/layout.tsx`.

## One address for every language

A page has one address, whatever its language, so there are no `hreflang` links and no manifests per language. The
canonical URL is this address. The [README](../README.md#language-preferences) describes how a page gets its language.

The consequence for search engines: their crawlers usually send no `Accept-Language`, so they receive and index the
English page. The German and Russian texts are no longer in the index and cannot be found by their words. Visitors
from a search result still get the page in their own language. This was decided in
[#1108](https://github.com/KirDE/loud-weekend/issues/1108). Until December 2026 each page also had an
address with `/en/`, `/de/` or `/ru/`. These redirect permanently, and search engines replace them step by
step. Expect the number of indexed pages to fall accordingly. Keep the redirects, because
sent messages, bookmarks and other sites still use the old addresses.

## Artist pages

An artist has a page and sitemap entries while a current edition that is not paused, or an archived edition
with a snapshot, announces the act. Archived editions and current editions whose last day is over (UTC) are
listed in a separate section with past appearances. Search, matching, playlists and "My artists" use current
editions only.

The title names the festival appearances and their year if all of them share one. The description names the next three
festivals with place and dates, and up to three genres. The page also carries a `MusicGroup` for search engines with
the known aliases, genres, public links and licensed picture, and a `MusicEvent` for every announced appearance with
valid dates. Unknown facts, cancelled appearances and past festivals stay out.

## Directories

`/artists/`, `/countries/` and `/months/` list the catalogue, and `/browse/` leads to all of them. The sitemap names
each one only while it has entries. `/artists/` shows 60 names per page. A search (`?q=`), a first letter (`?letter=`)
and a further page (`?page=`) are parts of the same directory: they name `/artists/` as canonical and carry `noindex`,
because the sitemap already lists every artist page.

## Not-found and error pages

An unknown address answers 404 and a failed page 500, both with `noindex`. A failed page can also carry its own
`index, follow`, and so can a page that calls `notFound()`, but only after the browser has drawn it. There the
status prevents indexing. `app/not-found.tsx`, `app/error.tsx` and
`app/global-error.tsx`, which replaces a failed root layout, share the body in `components/ErrorPage.tsx`.
That body sets the localized title and reads no data, so it also works without the database. Next renders
`not-found.tsx` along with every page, so do not add catalogue reads to it. For an unknown festival or
artist address the browser asks `/api/catalog/address-matches/` for pages with a similar slug, name or alias.

The error page never shows the message of an error. Its reference is the `digest` that Next writes to the
application log together with the error. An error that happened only in the browser has no reference.

## Edition detail metadata

Festival series and exact-year dossiers use the same public-fact description
and MusicEvent projection. An exact-year dossier declares its own
year URL in canonical metadata and, when present, in JSON-LD, not the series URL.
A tracked next edition names no preview image, because only current and archived editions have one.
Paused editions or editions without a valid start date and date range emit no
MusicEvent; they retain their normal page, metadata and canonical URL. Unknown
performers and ticket availability stay omitted. An act with a reviewed cancellation in the
[day list](timetables.md#official-lineup-by-day) is not a performer, and neither the festival description nor the artist
description announces it, even while the roster still contains it. A description names at most three
acts or festivals and gives the number of the others. [Place coordinates](https://schema.org/geo) come only from the
reviewed venue for that edition. A general map pin never becomes event
coordinates, and coordinates are not a substitute for a verified street address.
Verified free-entry claims are current-edition only. The schema does not turn
ticket-page links, aggregate availability or listed prices with unknown fees
into offers. A priced offer needs a verified fee-inclusive admission price and
currency for the exact edition. The visitor-facing ticket panel still shows
reviewed ticket links, status and any supported price evidence. Structured and
social URLs share the configured deployment base path.
Validate representative live pages with Google's Rich Results Test after the
release; local schema and canonical checks do not prove Google eligibility or
indexing.

## Announcements feed

`/announcements/feed.xml` is an Atom feed with the 50 newest changes of the public
announcements timeline. The timeline names the feed in its metadata, so a feed
reader also accepts the address of the timeline. The feed is in English and its
address contains no language, so that a subscription survives route changes.

The feed uses the timeline's own public projection (`readPublicAnnouncements`).
Pending changes, editions without a public record and internal receipt data stay out.
Each entry links to the exact edition, and its id is derived from the publication
receipt. Never change these ids: feed readers would show every entry as new.
Clients may cache the feed for five minutes and can revalidate it with its `ETag`.
A catalogue without published changes answers 404, because Atom requires the time
of the last change. The feed does not belong in the sitemap.

## Search engine checks (verified property owner)

1. Run the HTTP check before using a webmaster console. If it fails after an
   approved release, compare with the previous release and fix or roll back the
   sitemap/metadata change before asking search engines to recrawl.
2. In [Google Search Console](https://support.google.com/webmasters/answer/7451001),
   choose the verified property and inspect the sitemap's status and discovered
   URL count. Use [URL Inspection](https://support.google.com/webmasters/answer/9012289)
   on one festival, one artist and one archived edition. Compare the
   declared and Google-selected canonical, the last crawl and indexing state.
3. In Bing Webmaster Tools, check the submitted sitemap's status and use
   [URL Inspection](https://www.bing.com/webmasters/help/url-inspection-55a30305)
   for the same sample. Compare the indexed result with the live test.
4. Track release and crawl dates, sitemap status, and unexpected changes in
   discovered and indexed counts. Investigate persistent drops, wrong
   canonicals, failed crawls and blocked URLs rather than treating a newly
   published URL's initial indexing delay as an incident.

The HTTP check does not assert that a search engine has indexed any page.
Credentials are needed only in the consoles, not in the app or CI.

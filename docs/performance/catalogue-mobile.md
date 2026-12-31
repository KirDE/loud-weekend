# Mobile catalogue benchmark

The catalogue still searches and filters the entire result set. Rendering the first 48 cards and progressively revealing further matches bounds initial document size and avoids reconciling hundreds of cards on each search keystroke.

## Reproduce locally

1. Use the pinned Node version and a freshly migrated, loopback-only PostgreSQL database named `loud_weekend_475_mobile_test`. Run `node --import tsx tests/support/seed-large-catalogue.mjs` against that database. This adds 550 synthetic festivals, 1,650 synthetic editions and 3,500 synthetic artist profiles after the migrations' single initial festival.
2. Build the baseline (`8958015`) and this branch independently with `next build --webpack`. Copy `.next/static` and `public` into the corresponding standalone server outputs (under `.next/standalone/.next/static` and `.next/standalone/public`). Start both servers on different loopback ports against the same fixture. Use a disposable auth secret, no analytics endpoint and no production provider configuration.
3. With the repository's Playwright Chromium installed, run `node scripts/benchmark-mobile-catalogue.mjs http://127.0.0.1:3280 http://127.0.0.1:3281`. Use the baseline URL first. The benchmark alternates three cold-browser runs per build at 390×844, 4× CPU slowdown, 150 ms latency and 1.6 Mbit/s down. Third-party requests and service workers are disabled.

## Observed medians

| Measure                          |  Baseline | Candidate |
| -------------------------------- | --------: | --------: |
| Initially rendered cards         |       551 |        48 |
| LCP                              |  1,244 ms |    780 ms |
| CLS                              |         0 |         0 |
| TTFB                             |    363 ms |    390 ms |
| Compressed navigation HTML       |  48,800 B |  32,860 B |
| Compressed requested JavaScript  | 155,755 B | 162,484 B |
| Type query to one matching card  |  5,558 ms |  1,080 ms |
| Longest recorded lab interaction |    920 ms |    152 ms |

The candidate includes the catalogue projection change. These are local lab measurements, not Lighthouse scores or field INP. The typing measurement includes Playwright input and final DOM observation; the interaction measurement is the maximum observed Event Timing duration for this specific journey. The benchmark also checks `private, no-store`, full-catalogue search and document overflow. The browser suite separately verifies opening the next results, keyboard focus and comparison preservation.

## Isolated projection benchmark

Run `node --import tsx scripts/benchmark-catalog-projection.mjs` with the pinned
Node runtime. It executes the real `DatabaseCatalogRepository.read()` projection
against in-memory delegates inside its normal RepeatableRead callback. The
fixture contains 550 current festivals, 1,650 edition rows and 3,500 artists;
no database connection, provider access or production data is used. The script
asserts those output counts, warms up eight reads, and reports p50/p90 for 35
reads plus a complete projection digest.

This measures JavaScript projection work only, not SQL/network latency, browser
rendering, Lighthouse or field Web Vitals. Use the separate mobile procedure
above for the rendered large-catalogue journey and its recorded baseline.

## Festival and country pages

`generateMetadata` and the page body share one catalogue transaction only if both call `getCatalog()`
with the same options; different options open a second one. Festival and exact-edition pages send
per-artist data to the browser only for their own announced acts.

## Size of the HTML

Next.js writes the props of client components into the HTML, so everything a page passes to them counts.

- The home page sends one list of artist names. Line-ups refer to it by position, and `HomeCatalogue` rebuilds the
  objects that `FestivalExplorer` expects ([home-payload.ts](../../lib/home-payload.ts)). A festival field that
  the home page starts to show must be added to `festivalFields` there.
- A festival page sends the related festivals without their other facts. The browser ranks them, because only the
  browser knows the favourites. Shared acts rank first, so `relatedFestivalData()` leaves out each festival with
  fewer shared acts than the third-best one. If fewer than three festivals share acts, favourites can bring up any
  festival of the season, and the page needs all of them.
- Country and month pages send the line-ups, artist names and favourite names of the listed festivals only.
  `lineupsOfFestivals()` cuts them from the complete line-ups, for the related festivals too. It keeps no name
  that several artists of the whole catalogue share, even if only one of them plays at a listed festival.
- Each planner page gets only what it shows ([planner-payload.ts](../../lib/planner-payload.ts)). Only the playlist
  page gets line-ups, packed like those of the home page.

`tests/page-size.e2e.test.mjs` fails when a page of the large fixture exceeds its limit. The `release-tests` job
runs it with the production build. To run it locally, create and migrate the database of step 1 above, run
`npm run build` and then `node --import tsx --test tests/page-size.e2e.test.mjs`. The limits leave some room above
the sizes of December 24:

| Page of the large fixture                          |      Before |     After |     Limit |
| -------------------------------------------------- | ----------: | --------: | --------: |
| `/`                                                | 1,623,069 B | 535,008 B | 600,000 B |
| `/festivals/mobile-fest-1/`, enough shared acts    | 1,191,799 B |  37,085 B |  50,000 B |
| `/festivals/mobile-fest-100/`, every festival      | 1,192,168 B | 475,176 B | 530,000 B |
| `/countries/de/`, 92 festivals                     |     ~617 KB |   ~260 KB | 290,000 B |
| `/months/07/`, 92 festivals                        |     ~617 KB |   ~260 KB | 290,000 B |
| `/planner/`, before with all views on one page     | 1,670,926 B | 189,794 B | 210,000 B |
| `/planner/calendar/`                               |           — | 469,896 B | 520,000 B |
| `/planner/budget/`                                 |           — |  82,693 B |  92,000 B |
| `/planner/playlist/`                               |           — | 309,360 B | 345,000 B |

The sizes with `~` are calculated from the page data and the rendered content, not measured with a build.
The planner was measured on December 31.

The same test limits the linked style sheets of the home page to 52,500 B without compression. In a production build
of December 31 the global styles and fonts had 49,867 B, or about 10.6 KB with gzip. All pages share this style sheet.
The rows of the plan, the navigation of the planner and the playlist filter take about 2 KB of it.

Find out what grew before you raise a limit. The target for the production catalogue is 200 KB per page.

## November 29 acceptance rerun

Six alternating throttled runs of baseline `8958015` and `71831389` measured
median query-to-render 10,837 -> 2,377 ms, longest lab interaction 1,832 -> 280 ms,
and zero CLS. However LCP was 3,020 -> 3,548 ms, compressed HTML 48,801 ->
122,538 B, and requested JavaScript 155,287 -> 222,086 B. These are current local
lab observations, not field INP, Lighthouse scores or a universal device budget.

A trial omitting home timetable/day payloads (`51b9e6ef`) did not improve the
large fixture: HTML was 122,741 B, median LCP 3,652 ms and typing 2,601 ms in its
follow-up run. The fixture has no timetable rows, so that optimization was
withdrawn rather than presenting an unmeasured payload saving. Full home and
season facts remain intact.

Read-path profiling then exposed a lifecycle lookup per current edition.
Against the same 551-current-edition disposable database, the original reader
issued 2,780 SQL queries (551 lifecycle lookups) in 2,689 ms; batching PostgreSQL
group maxima reduced that to 26 queries (one lifecycle lookup) in 972 ms. The
complete public projection digest was identical before and after. These timings
include connection/transport overhead and are not isolated CPU measurements.
The batched reader retains RepeatableRead, validation of latest and approved
proofs, immutable approval-audit checks and fail-closed corrupt evidence. It
fetches only rows at per-edition timestamp maxima, not entire history tables.
A new rendered comparison remains required before final performance acceptance.

## Overlapping page requests

Pages read the catalogue through `getCatalog()`. The web process runs their reads one at a time
([read-queue.ts](../../lib/catalog/read-queue.ts)). Requests that arrive while a read runs and need the
same options share the next one. It starts after they arrived, so sharing it never shows data that is
older than the request. A read that takes longer than eight seconds no longer holds up the others. If a
shared read fails, all requests that wait for it fail.

The queue exists because reads compete for the one JavaScript thread. Without it, the first ten reads slow
each other down and hold every pool connection for seconds, and the others wait until the start limit
expires. A larger pool would not remove that cause. All combinations of options share one queue, so each
transaction stays short and further below its limit.

On December 24, 60 reads started at once in a new process, in the four combinations of options that most
pages use. The synthetic database held 74 festivals, 134 editions, 1,237 artists and 4,464 lineup entries.
Two runs each on a busy machine, so compare only the columns:

| Measure                       |   Without the queue |  With the queue |
| ----------------------------- | ------------------: | --------------: |
| Successful reads              |       0 and 2 of 60 | 60 and 60 of 60 |
| Transactions that ran         |            10 and 5 |         4 and 4 |
| Longest wait for a connection | 10,289 and 6,945 ms |    80 and 35 ms |

The transaction limits in [read-limits.ts](../../lib/catalog/read-limits.ts) are longer than Prisma's defaults
because they also count the time in which the process renders other pages. The sitemap and the offline catalogue
do not use the queue, but have the same limits. Offline trips, link previews and shared plans have only the
longer start limit, because their own queries are small.

## Reuse between requests

The web process keeps the last result for each combination of options
([kept-reads.ts](../../lib/catalog/kept-reads.ts)). Each request first asks PostgreSQL for the version of the
catalogue: the row count and the sum of the writing transactions (`xmin`) of every table in `watchedTables`.

- **Same version:** the page uses the kept result.
- **Any committed insert, update or delete in these tables**, by whichever process: the request reads the
  catalogue again. A publication, playlist or review decision is therefore visible at the next request.
  Each step of a source check also counts, because it updates `FestivalSource`.
- **After five minutes** the request reads again in any case. This limit applies to what the version does not
  cover: a later review of a source check, and states that change with time alone, such as an overdue check
  or an approved ticket offer after its 24 hours. It also bounds the unlikely case that overlapping
  transactions change one table without changing its row count and sum.

A table that is new in the catalogue read belongs in `watchedTables`; a test compares both. Kept results are
frozen, contain only public catalogue facts and never depend on the visitor. The responses stay uncached.
The sitemap, the offline catalogue, the health check and the workers still read the database each time.

On December 24, with about the database size of the table above and 29,600 ingestion attempts, a full read
took 2.1 to 3.2 seconds (median) on a busy machine, of which 1.2 to 1.4 seconds were Node work. A reused read
took 30 to 63 ms, with 5 to 15 ms of Node work. One kept result occupies about 5 MB.

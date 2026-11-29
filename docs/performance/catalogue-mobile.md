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

## Current acceptance measurements

The November 29 rerun compares baseline `8958015` with `71831389` using the same
large disposable fixture and six alternating throttled browser runs. Median
query-to-render improved from 10,837 ms to 2,377 ms and the longest lab interaction
from 1,832 ms to 280 ms; CLS stayed zero. However median LCP regressed from 3,020 ms
to 3,548 ms, compressed HTML grew from 48,801 B to 122,538 B, and requested
JavaScript from 155,287 B to 222,086 B. These are local lab observations, not
field INP or Lighthouse scores; they do not establish a universal device budget.

The home reader now omits detail-only timetable and lineup-day arrays from the
client festival projection. Full server-side edition records remain available
to season/calendar consumers; discovery lineups, search aliases, comparison
facts, venue and freshness fields are unchanged. A follow-up rendered benchmark
is required before accepting this payload change; do not treat the earlier
mobile table as evidence for the current build.

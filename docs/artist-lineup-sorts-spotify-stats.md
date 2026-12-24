Festival detail sorts only the non-headliner section: official source order by
default, locale-aware alphabetical order (base collation), first scheduled
performance by local calendar date/start, and Spotify artist popularity descending.
Cancelled performances and missing/invalid dates or start times do not establish
chronological order. Unknown popularity sorts last; a returned zero is real data.
All ties preserve the official lineup position. Headliners keep their own section.

The artist page labels the Spotify popularity index (0–100) and followers in
English, German and Russian. Neither statistic is monthly listeners. A successful
observation carries the Spotify artist ID, Web API source URL and UTC checked time;
followers are stored as nullable BIGINT and projected as a JSON-safe number.
The single nullable migration adds no default values or backfill. It has not been
applied to any database by this task.

`Artist.freshness` and `Artist.recentSetlists` are JSON columns, so the catalogue
repository checks their shape on read. The artist page leaves out the refresh
intervals unless all three are stored, and any setlist without date, venue and URL.
It leaves out the sources section when no identity, Spotify statistics, provenance or
refresh intervals are stored.

Stats refresh runs hourly through the `spotify-stats` collection timer, with a
24-hour gate on each verified artist observation and the shared artist-enrichment
lease. `scripts/refresh-spotify-stats.mjs` is independent of MusicBrainz completed
checkpoints, so introduction of stats and later identity resolutions are not
silently skipped. It retains a durable run summary in OperationalState.
Each run requests at most 200 artists, oldest check first and never-checked artists
before all others. A run that reaches this limit succeeds, counts the artists that
are still due as `deferred`, and the next run continues with them. When a request
stores no observation (removed artist, conflict, provider failure), the summary keeps
its time in `failedChecks`, so the artist waits behind older checks instead of filling
every batch. `providerStopped` is true when a rate limit, missing or rejected credentials
or a transport failure ended the requests of the run, or while the
[Spotify pause](playlist-provider-workers.md) shared by the Spotify jobs lasts.
This order, the request limit and the failed checks live in
`lib/catalog/artist-batch.ts`, which knows no provider; other
jobs that work through all artists should use it too. A failed run logs one line with a
known reason or the error type and codes; it never logs driver messages, connection
details or provider responses.
The original artist-enrichment integration remains available for ad-hoc refreshes.
Only existing SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET configuration is used.

The hourly `artist-identities` job (`scripts/resolve-artist-identities.mjs`) looks up each
catalogue artist in Spotify and MusicBrainz and stores the evidence in OperationalState.
It repeats a completed lookup without a single match after 30 days, because providers add
links later. New artists come first; repeated lookups, oldest first, use only the rest of
the batch. An artist that already has a Spotify identity in the catalogue is not looked up
again. In the job output, `repeated.lookedUp` counts the completed repeated lookups of the
run and `repeated.linked` those that found a link. `providerStopped` is true when a rate
limit or the Spotify pause ended the Spotify requests of the run. Artists that were not
looked up then stay due. The second step asks only MusicBrainz and goes on.

Canonical identities may be filled from the resolver's single cross-provider
match only when both provider names exactly agree, MusicBrainz explicitly links
the Spotify ID, and a fresh Spotify Get Artist response confirms that ID/name.
Publication rechecks the persisted resolver evidence, canonical ownership,
existing identities/verified links, administrative overrides and pending changes
in a serializable lease-fenced transaction. Conflicts and ambiguous matches are
not overwritten. Each new verified Spotify link has provenance and an audit entry.
No name-only match or playlist mutation is accepted.

Spotify's Get Artist documentation marks both popularity and followers deprecated:
https://developer.spotify.com/documentation/web-api/reference/get-an-artist
A successful artist response with omitted/null/invalid fields records null for
those fields. Wrong ID/type, transport errors, forbidden/rate-limited responses,
missing configuration and temporary API failures retain older metrics and their
original timestamp. An artist-specific 404 does not stop other artists. For authentication, rate-limit
or transport failures the fetcher stops requests for the rest of that invocation, then retries on the next due artist-enrichment run.
An observation older than the stored snapshot cannot overwrite it. No name-based
homonym or inferred zero is accepted. No live provider request was made for tests.

Verification: npm run typecheck; node --experimental-strip-types --test
--test-isolation=none --test-skip-pattern=symlinked with artist-lineup-sorts.test.ts,
artist-spotify-stats.test.mjs, artist-enrichment-publication.test.mjs,
artist-enrichment.test.mjs, artist-identities.test.mjs, artist-localization.test.mjs,
lineup-announced-ui.test.mjs and timetables.test.mjs. The existing symlinked
entrypoint test uses spawnSync, which this sandbox rejects with EPERM; its
entrypoint/exit/error behavior was separately verified through a shell symlink
invocation with DATABASE_URL empty. No DB integration or migration execution was
performed.

Changed files:
- UI: components/FestivalDetail.tsx, components/ArtistDetail.tsx,
  components/LanguageProvider.tsx, app/globals.css.
- Page wiring: app/festivals/[slug]/page.tsx,
  app/[lang]/festivals/[slug]/page.tsx.
- Domain and sorting: lib/domain/artist.ts, lib/festival-lineup.ts.
- Identity, refresh and repository: lib/artist-spotify-identity.ts,
  lib/catalog/artist-spotify-stats.ts, lib/catalog/repository.ts,
  scripts/enrich-artists.mjs.
- Schema: prisma/schema.prisma,
  prisma/migrations/20261008120000_artist_spotify_stats/migration.sql.
- Tests: tests/artist-lineup-sorts.test.ts, tests/artist-spotify-stats.test.mjs.
- Documentation: docs/artist-lineup-sorts-spotify-stats.md.

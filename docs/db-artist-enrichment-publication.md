# Artist enrichment publication

The hourly `artist-enrichment` job (`scripts/enrich-artists.mjs`) looks up catalogue artists
in MusicBrainz and fills missing identities, origins, genres and links. It never replaces a
stored value.

## Batches

Each run requests at most 100 artists, never-checked artists first, then the oldest check. The
order and the limit come from [`lib/catalog/artist-batch.ts`](artist-lineup-sorts-spotify-stats.md).
The publication stores the check with each artist, so the next run continues with the others:

- `Artist.enrichmentCheckedAt` is the time of the last completed check.
- `Artist.enrichmentReason` says why it established no identity, for example `no_exact_match`,
  `multiple_exact_matches` or `truncated_provider_search`. It is empty for a resolved artist.

A resolved artist is checked again after 90 days, an unresolved one after 30. The artist page
names the interval and the date only for a resolved artist.

Requests keep a distance of 1.1 seconds. A run waits up to 60 seconds if `Retry-After` asks for it.
A longer wait ends the run, and later runs send no request before that time. A run also ends after
15 minutes. When an artist gets no usable answer, the run continues, and `enrichmentRun.failedChecks`
in the job state keeps the time: the artist waits behind older checks and stays due.

## Evidence and publication

The searches, the result and the publication receipt of the current batch live in the
`artist-enrichment` row of OperationalState, whose lease the Spotify statistics job shares. The next
batch replaces them after their publication; the audit entry `ARTIST_ENRICHMENT_PUBLICATION`
keeps the result, the review reasons and the searches of unresolved artists. An interrupted run is
published first by the next run. Imported provenance (`importedEvidence: {hash, evidence}`) is
validated and moves to the audit entry in the same way; it never authorizes a provider identity or
bypasses review on its own.

A leased publisher verifies canonical names, bounded provider searches, cross-
provider identity evidence and policy before updating profiles. Homonyms and
incomplete searches stay in review. An artist that the Spotify identity job has linked gets a
MusicBrainz identity only if that link came through the same MusicBrainz artist. Result/cache/provenance
hashes invalidate a previous receipt when evidence changes.

Bounds of one batch: 1000 profile/review entries, 10 MB serialized evidence, bounded object depth
and string length; credential-bearing evidence is refused without being echoed.

## Operation

`festival-radar-collection-artist-enrichment.timer` starts the job at minute 47. A deployment switches
the timer off and on by the same rules as the
[playlist timers](spotify-playlist-operations.md#failure-alerting-and-recovery). After each complete run
`shared/collection-jobs/artist-enrichment/latest.json` contains:

- `checked`, `failed`, `deferred` (due, but left for a later run) and `changed` fields of this run,
  and `pausedUntil`, the end of the last long wait that MusicBrainz asked for;
- `catalogue`: all artists, how many are checked and resolved, the unresolved ones by reason, and how
  many have genres and an origin.

A failed run writes its reason to the journal and keeps the previous file:
`journalctl -u festival-radar-collection@artist-enrichment.service`.

## Reviewed Spotify identities

Use the protected artist draft flow when the automatic resolver cannot establish
a Spotify identity. The [on-host administrator](production-deployment.md#administrator-automation-on-the-host)
can submit an artist draft to `POST /api/admin/` with `values.spotifyIdentity`.
Supply the exact canonical artist and Spotify IDs and two retained observations.

- `festivalCard` identifies the configured source and current edition, the billed
  artist, the direct link used for verification, and the capture's URL, time and SHA-256.
- `firstParty` records the linked artist site, artist Linktree profile or exact
  festival-card YouTube video. Retain the source capture and identify the Spotify
  link by its locator, URL, observation time and capture SHA-256.

An administrator attests to the two retained observations. The application
validates their scope and verifies the exact Spotify type, ID and name through
Spotify's Get Artist endpoint. The submitted URLs become evidence and are never
fetched by the application. The sealed draft records the verified Spotify result
and the canonical baseline. Approval repeats the profile and ownership checks,
including the confirmed appearance and existing provider data. Complete both steps
within seven days of the source observations and within a day of staging.

Approve the pending change through `POST /api/admin/changes/<changeId>/`. The
Spotify identity, verified link, provenance and approval audit commit together.
The operator can retry the same decision to recover its original audit ID. Verify
the result using the protected importer `identities` operation. Lineup changes
retain their own review, and identity review schedules no playlist or notification work.

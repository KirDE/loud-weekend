# Artist enrichment publication

Enrichment evidence, provider cache, work progress and publication receipts live
in OperationalState. Each invocation validates the current checkpoint rather than
converting historical formats. Imported provenance is retained as
`importedEvidence: {hash, evidence}` and is validated before publication; it never
authorizes a provider identity or bypasses review on its own.

A leased publisher verifies canonical names, bounded provider searches, cross-
provider identity evidence and policy before updating profiles. Homonyms and
incomplete searches stay in review. Result/cache/provenance hashes invalidate a
previous receipt when evidence changes. Resuming work retains completed profiles
and unfinished reviews rather than starting a new batch.

Bounds:1000 profile/review entries,10MB serialized evidence, bounded object depth
and string length; credential-bearing evidence is refused without being echoed.
Tests cover current identity resolution, evidence integrity, lease fencing,
idempotent publication and restart behavior. Schema-history data normalization is
not a runtime compatibility layer or recurring transition test.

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

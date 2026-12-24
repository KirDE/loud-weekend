# Spotify playlist operations

The `Refresh festival playlists` workflow is manually dispatchable and calls
the protected production API. Production exports the committed PostgreSQL
catalogue, refreshes provider playlists, validates provider read-back, and
commits verified playlist metadata to PostgreSQL transactionally. Repository
status JSON is a seed/test fixture and is never mutated by production.

## Credentials and rotation

The repository Actions secrets are `SPOTIFY_CLIENT_ID`,
`SPOTIFY_CLIENT_SECRET`, and `SPOTIFY_REFRESH_TOKEN`. Never put their values in
the repository, workflow output, issues, or pull requests.

Rotate the client secret and refresh token together from the Spotify developer
dashboard and the repository's Actions secrets page:

1. Generate a new client secret and complete OAuth authorization for the
   dedicated playlist account with only the two playlist modification scopes.
2. Replace all three repository Actions secrets. Keep the previous client
   secret valid until verification is complete when Spotify permits overlap.
3. Manually dispatch `Refresh festival playlists` and confirm the refresh and
   status-build steps succeed and the proposed metadata contains HTTPS Spotify
   playlist URLs, non-negative artist/track counts, and current timestamps.
4. Revoke the previous secret/token and dispatch the workflow once more.

Rotate immediately after suspected disclosure or maintainer access changes,
and otherwise at least every 90 days. Record the rotation date, never the
secret value, in the private operations log.

## Failure alerting and recovery

Repository administrators should watch failed Actions runs and enable GitHub
email or web notifications for Actions failures. A red `Refresh festival
playlists` run is the operational alert; inspect the first failed step before
retrying.

- Authentication errors: rotate the client secret and refresh token, then run
  a manual verification.
- Spotify `429` responses: respect `Retry-After`; do not launch overlapping
  manual runs. Workflow concurrency already serializes refreshes.
- Upstream/setlist failures: retry after the provider recovers and verify that
  no incomplete status PR is merged.
- Database status update failure: inspect the durable playlist refresh request,
  provider read-back artifact, and application log before retrying.

After a refresh, open each affected festival page and confirm the Spotify link
and artist/track counts match the production API response.

## Artist-name containment is not identity proof

The primary-artist safeguard rejects strict token-multiset containment in either direction
before dropping stop words (so repeated tokens and meaningful prefixes remain distinct)
(e.g. a short act name versus an unrelated longer artist name). Reviewed aliases
are resolved by the shared canonical selection boundary in both the catalogue exporter
and native provider worker. Verified Spotify IDs require the existing LINKED identity
and agreeing verified provider link; they are carried through parsing, cached search
and top-track filtering, with exact primary-ID checks overriding display names.
Raw fuzzy containment cannot
substitute for an alias. Case, punctuation and featuring-clause normalization and
explicit live-repertoire bindings remain supported.

This policy only changes future discovery. Frozen plans and unknown provider
operations remain immutable. Reconcile the existing generation, preserve its
year-scoped URL, and use the audited scoped refresh path after deployment for an
affected plan; never blindly replay or rewrite the old plan.

Canonical-name festival exports also carry `acceptedPrimaryNames` from persisted
canonical names/aliases, including unresolved provider identities. Discovery
retains this set through parsing, search caching and fallback filtering. Only an
exact accepted-name primary credit selects that alias for policy evaluation;
fuzzy containment is never alias evidence, and verified provider IDs still win.
Identity counters normalize `&`/`and` equivalently without removing meaningful
stop words or repeated words.
Accepted names are filtered against all canonical/alias owners, including archived
rows; a shared label is never accepted as an identity. A colliding canonical
name also cannot replace the unique requested billing alias as the search query.
Exact alias matching preserves normalized word order. New frozen reports retain
the accepted names for YouTube parsing and candidate policy; existing frozen
reports without this evidence are not retroactively relabeled or rewritten.
Exact accepted-credit equality uses the same NFKC/trim/lowercase key as global
ownership resolution, retaining punctuation. Normalized token counters are only
for containment checks, not accepted-alias identity. If the canonical label
collides, the search keeps the actual requested billing alias, not the first
stored alternate alias. Pinned Spotify top tracks are requested once per act,
even when fewer than five eligible tracks remain and multiple aliases exist.

Artist discovery makes one additional bounded fielded search when the first five
generic results contain no exact credit. Exact NFKC/trim/case-normalized names
outrank fuzzy punctuation matches. Exact credits are accepted before the fuzzy
token predicate, including non-Latin and all-stop-word names; other unpinned
candidates must pass the primary-name safeguard before top tracks or follower counts.
This is discovery only, not a canonical identity publication or provider pin;
verified IDs, accepted aliases and reviewed repertoire retain their existing paths.

## Failed lookups during discovery

A complete plan is frozen, so discovery settles failed lookups before it completes one:

- An act without tracks because of a failed lookup stays open. The checkpoint keeps the acts before it, and the
  next worker run searches this act again. After three runs the act is recorded without tracks
  (`Lookup incomplete`) and discovery continues with the next act.
- HTTP 404 from setlist.fm means no setlist evidence, not a failure. HTTP 404 for a linked Spotify artist profile
  means a removed or mistyped ID and leaves only that act without tracks (`provider_artist_not_found` in the
  report). Discovery does not search for it by name; correct the linked identity instead.
- A result without any track is not frozen. The run fails as `spotify_discovery_empty`, the checkpoint is
  deleted, and the whole search starts again after the normal growing retry delay.

Any other Spotify error while the follower counts are first read, and every Spotify error in a reviewed repertoire,
still stops the run without a plan. The worker retries it with that same delay. A resumed run takes the follower
counts from the checkpoint. There the same error, including 401 or 403 for revoked credentials, is a failed lookup
of that act, so a plan can still be frozen with acts missing. After an outage or a credential problem, check the
festival pages for `Lookup incomplete`.

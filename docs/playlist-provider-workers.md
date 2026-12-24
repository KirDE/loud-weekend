# Independent playlist provider workers

`playlists-db` now invokes Spotify only. `playlists-youtube` invokes YouTube only.
Each has its own systemd service invocation and ten-minute timer. Their process
locks are independent.
They can process different festivals concurrently; the existing festival/parent
lease deliberately serializes two providers editing the same generation.
The [operations runbook](spotify-playlist-operations.md) covers credentials, the provider state and recovery.

Plans, creation markers, pending writes and archive protections remain on the
original `CatalogPlaylistRefresh`. No task is copied, cleared or silently retried.
`OperationalState` keys `playlist-provider:v1:<provider>:<job>` contain independent
attempts, retry times, diagnostics and completion. Before either provider claims a job,
it restores every job of that festival whose lease has expired from the durable parent
before-image of the provider that held it. A crashed older job therefore cannot block a
newer publication; a live lease still does. A provider failure cannot claim the
other provider succeeded. The parent completes only when every explicitly
requested provider has completed. Explicit provider-only publications are honored.
existing failed rows without a retry time remain held; cancellation is never inferred
from status text. Initial YouTube retries retain their existing native schedule.
Spotify does not inherit a YouTube delay. When a publication requests both providers,
YouTube leaves the job unclaimed until Spotify has staged its song report: the wait
counts no attempt, sets no delay and is not a failed refresh. If a newer Spotify plan
exists, the missing report can no longer arrive and YouTube records a failure.
Newest edition publications are selected before eligibility, so older generations
cannot win by being older in the queue.
A run goes through the open jobs, oldest first, until it can claim one. Their number
is not limited, so jobs that are finished for this provider, held or waiting cannot
keep a newer job from its turn.

Only an exact structured `403 quotaExceeded` response establishes an account-wide
YouTube block. Its reset uses America/Los_Angeles midnight including DST. Read
quota failures retain creation/insert uncertainty; a read refusal never releases a
write intent. Expiry permits normal attempts, not replay of unknown writes.

Spotify limits the requests of the whole app and names the wait in `Retry-After`. The
playlist discovery does a wait of up to 60 seconds itself if it ends within the first
eight minutes, because the worker stops a discovery after ten. Any other wait ends the
run and keeps the finished artists. The state `playlist-provider-quota:spotify:v1` then
stores when the pause ends, at most 24 hours later. Until that time the playlist job
claims no Spotify work, and the hourly
[statistics and `artist-identities` jobs](artist-lineup-sorts-spotify-stats.md) send no
request to Spotify. A shorter answer never shortens a stored pause. A playlist run that is
already working when another job stores a pause ends with its own next refusal.
A playlist update never repeats a refused request in the same run: a long wait is stored
(reason `spotify_paused`), after a short one the normal retry follows. The statistics job
stores every wait. The `artist-identities` job does one wait of up to 60 seconds per
request itself and stores any other. Requests of visitors and administrators do not read
the pause.

## Quota and useful work

The 5,000-unit local attempt bound is not 5,000 writes: reads cost 1, modifications
cost 50. One hundred modifications is therefore an upper bound before reads and
metadata operations. Per-attempt `quotaUsed` does not measure remaining account
quota, and published playlist counts omit verified-but-unfinished generations.

YouTube reconciliation retains a longest ordered subsequence of desired videos,
then removes only incompatible items and inserts only missing items at explicit
positions. Existing complete lists are no-ops. Full ordered readback, uniqueness,
owned edition identity and durable per-insert intent confirmation remain required.
Edition identity means that the edition year is in the title and is the only year in
the title and description. Year-like numbers inside the festival's own name and in the
creation marker on the last description line are ignored.
Existing prefix-only intents retain their original interpretation. The regression
scenario adds 50 front-loaded videos to an existing 54-video suffix with exactly
50 modifications, zero deletions and fewer than 3,000 local units.

Spotify batches also use explicit insertion positions and verify each acknowledged
chunk before submitting the next. Creation retries read only after transient 404;
acknowledged or ambiguous creation requests are never resent.

## Covers

A run without a playlist job gives at most one playlist its cover: a square image with the festival logo from the
catalogue and the edition year. Only playlists that the worker has read back get one, and only for current editions of
this year or later. The upload changes no title, link or track. A cover is sent once. Another logo, or a higher
`design` number in `lib/catalog/playlist-covers.ts`, replaces it.

Spotify accepts covers only with the scope `ugc-image-upload`. To add it, do steps 2 to 4 of the
[token rotation](spotify-playlist-operations.md#credentials-and-rotation); the client secret can stay. YouTube uses the
existing login, and an upload costs one modification of the quota.

This query shows the result for every playlist:

```sql
SELECT state.key, state.payload->>'retryAt' AS "retryAt", cover.url, cover.result->>'status' AS status,
  cover.result->>'reason' AS reason, cover.result->>'checkedAt' AS "checkedAt"
FROM "OperationalState" state, jsonb_each(state.payload->'playlists') AS cover(url, result)
WHERE state.key LIKE 'playlist-covers:v1:%' ORDER BY state.key, status, reason;
```

- `APPLIED`: after the upload Spotify showed another image than before, or YouTube listed the custom image.
- `KEPT`: nothing more is sent until the logo changes. The reason is `logo_missing`, `logo_too_small` (both sides below
  48 pixels) or `cover_not_confirmed` (the provider accepted the image but did not show it within half a minute, so
  look at the playlist).
- `FAILED`: the provider refused the cover or the upload broke off. The reason is `spotify_scope_missing`,
  `<provider>_rejected_<HTTP status>` with the reason that YouTube names, `spotify_paused` or `cover_failed` (for
  example no connection or a refused login). A refusal leaves the present artwork.
  `youtube_rejected_403_forbidden` means that the channel may not use custom playlist images.

After a failure the provider gets no cover until `retryAt`, 24 hours later. Then the playlist that waited longest is
next. A failed cover never makes the run or a playlist job fail.

## Spotify failure reasons

A failed run logs `playlist_worker_failed stage=<stage> reason=<reason>` and keeps the same text as
`diagnostic` in the provider state. When Spotify rejects a request, the reason comes from the HTTP status only;
the reply is never logged. These reasons do not change the retry delay.

- `spotify_unauthorized`: Spotify refused the login (401, or 400 from its login service). Check the refresh
  token, the client ID and the client secret.
- `spotify_rate_limited`: too many requests (429). Do not start extra runs.
- `spotify_not_found`: the requested item does not exist (404). At stage `spotify_apply` this is usually the
  playlist.
- `playlist_rpc_failed`: an error without its own reason, for example another HTTP status or a programming error.

Not every rejection ends a run: see
[Failed lookups during discovery](spotify-playlist-operations.md#failed-lookups-during-discovery).

## Release acceptance

Run PostgreSQL provider-worker and actual fileless CLI tests, provider lock
tests, retained-intent JSONB validation, delayed/unknown-write Python regressions,
installer tests, typecheck and build. Verify installed file hashes and both timer
routes, original catalogue/archive identities, provider state separation and actual
owned ordered playlist content separately from job labels.

## Reconciliation holds

A provider result that requires ownership/creation reconciliation is `BLOCKED`,
not a transient retry. The immutable plan and reserved write intent remain intact.
Only that provider/generation is excluded from scheduling; other festivals and
the other provider remain eligible. Explicit reconciliation must resolve the
underlying identity before releasing the hold. Bounded insert/metadata/delete
readback delays retain their normal retry schedule.

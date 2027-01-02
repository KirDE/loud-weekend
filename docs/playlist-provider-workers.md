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

YouTube discovery accepts up to 5,000 parsed songs from the frozen Spotify report, allowing five songs for
each of up to 1,000 eligible artists. An empty or oversized report stops before search. Discovery keeps
one match record per parsed song in order, including misses and duplicate videos. Only the first match
for each video enters the playlist. The worker stages the complete plan on the original job before writing.

One run searches for about two minutes. If songs are left, it stores the searched ones in the `OperationalState` key
`playlist-discovery:youtube_music:v1:<job>` and ends as `youtube_discovery_checkpoint`. This counts no attempt, and
the next regular run continues. A failed search ends the run in the same way and is repeated first. The stored songs
apply only to the same job and the same song report. They are deleted when the plan is staged, or after seven days if
the job does not continue. The artist search for a Spotify playlist stores its progress under its own key.

Before each provider request, the Python adapter asks the lease guard, which checks and renews the lease in the
database. One guard process (`scripts/playlist-lease-guard.ts`) answers all questions of a run. It ends when it refuses
one, and the adapter then sends no request.

An insertion checkpoint carries both ordered ID lists, before and after the insert. The lease guard allows
both full lists for reservation, confirmation and explicit rejection. After an interrupted write the next
attempt reads the existing playlist and verifies the pending insert before it can continue the same plan.

A video can disappear between the search and its insert, which YouTube answers with `404 videoNotFound`. The step that
releases this insert also stores the video under `refusedVideos` in the `youtubeState` of the job, and the run goes on
with the next song. The staged plan stays unchanged. Progress, published counts, coverage and the songs on the artist
pages leave the video out. A newer line-up starts a new search and tries its videos again. Every other refusal ends
the run.

The 5,000-unit local attempt bound is not 5,000 writes: reads cost 1, modifications
cost 50. One hundred modifications is therefore an upper bound before reads and
metadata operations. Per-attempt `quotaUsed` does not measure remaining account
quota, and published playlist counts omit verified-but-unfinished generations.

A run starts no further change after eight minutes, because the worker stops it after ten and the last change needs
its read-back. It then ends as `youtube_time_bound_reached`. This is not counted as an attempt, and the next regular
run continues. As after the 5,000-unit bound, the job keeps its place in the queue, so younger YouTube jobs wait until
the playlist is complete.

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
acknowledged or ambiguous creation requests are never resent. Only after a
[refusal by Spotify](spotify-playlist-operations.md#failure-alerting-and-recovery)
does a later run send the creation again.

### Limits of the accounts

As documented by the providers on 24 December 2026:

- YouTube API: all calls except search and video upload share
  [10,000 units a day](https://developers.google.com/youtube/data/determine_quota_cost) by default. A new playlist costs
  50 units and each song 50, so 60 acts with five songs each need about 15,000 units, more than one day. A larger quota
  requires a [compliance audit](https://developers.google.com/youtube/terms/developer-policies).
- YouTube channel: the number of playlists has a maximum (`maxPlaylistExceeded`, 400), and new public or unlisted ones
  have a rate limit (`RATE_LIMIT_EXCEEDED`, 429); see the
  [error list](https://developers.google.com/youtube/data/reference/rest/v3/errors). Creating playlists and adding
  videos have [daily limits](https://support.google.com/youtube/answer/9890437), which may be higher with advanced
  features. New public playlists [count together](https://support.google.com/youtube/answer/57792) in YouTube,
  YouTube Music and the API. YouTube gives no numbers on these pages.
- YouTube content: the [spam policy](https://support.google.com/youtube/answer/2801973) forbids automated mass
  production of similar content. It covers all types of content and does not name playlists.
- Spotify account: up to about
  [11,000 playlists](https://developer.spotify.com/documentation/web-api/reference/create-playlist). The API
  [cannot delete one](https://developer.spotify.com/documentation/web-api/concepts/playlists).
- Spotify API: all apps of one developer account in the
  [Personal tier](https://developer.spotify.com/documentation/web-api/concepts/access-tiers) share a
  [request quota](https://developer.spotify.com/documentation/web-api/concepts/rate-limits). It applies per group of
  endpoints; the groups and their limits are not published. A refusal is a 429 with the reason `QUOTA_EXCEEDED`. Its
  `Retry-After` can be much longer than after a rate limit. What is known about the tier of our app is in
  [Verified user-selection playlists](selection-playlist-safeguards.md).

The decision about playlists per artist belongs to [#1115](https://github.com/KirDE/loud-weekend/issues/1115).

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
  48 pixels), `cover_not_confirmed` (the provider accepted the image but did not show it within half a minute, so
  look at the playlist) or `youtube_playlist_edition_mismatch` (the title or description on YouTube names another
  year or none, so nothing was sent).
- `SENT`: the upload has no clear answer, for example because the connection broke off. The next runs only read the
  playlist, at most once an hour. If it shows another image, the state becomes `APPLIED`. If the upload got lost, it
  becomes `FAILED` with the reason `cover_missing`. A replaced YouTube image keeps its ID, so there the state becomes
  `KEPT` with `cover_not_confirmed`.
- `FAILED`: the provider refused the cover or could not be read before the upload. The reason is
  `spotify_scope_missing`, `<provider>_rejected_<HTTP status>` with the reason that YouTube names, `spotify_paused` or
  `cover_failed` (for example no connection or a refused login). A refusal leaves the present artwork.
  `youtube_rejected_403_forbidden` means that the channel may not use custom playlist images.
  `youtube_rejected_403_quotaExceeded` also pauses the YouTube playlist jobs until the quota starts again.

While an image is on its way, the festival cannot change to its next edition. So an archived playlist never gets one.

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
- `spotify_rejected_<status>`: Spotify answered with 400, 403, 500, 502, 503 or 504. At stage `spotify_apply` the
  playlist may already hold the first songs of the new plan. The next run writes it again from the start.
- `spotify_unreachable`: the connection to the Spotify API failed or timed out.
- `playlist_lease_refused`: the lease of the job, its playlist or its plan changed during the run.
- `playlist_no_eligible_artist`: the line-up has no act for a playlist, because each one is excluded by its track
  policy or looks like a tribute act. The next retry reads the line-up and the policies again.
- `playlist_rpc_failed`: an error without its own reason, for example another HTTP status or a programming error.

Not every rejection ends a run: see
[Failed lookups during discovery](spotify-playlist-operations.md#failed-lookups-during-discovery).

## YouTube Music failure reasons

They are logged and stored in the same way, and they do not change the retry delay either.

- `youtube_song_report_incomplete`: the request is only for YouTube Music, and the newest Spotify song report lacks an
  act of the current line-up. Acts that the planner leaves out do not count. The next published lineup change creates
  a new report.
- `youtube_credentials_missing`: one of the two [login files](spotify-playlist-operations.md#credentials-and-rotation)
  is not set, or it is missing, empty or unreadable.
- `youtube_provider_rejected_404_videoNotFound`: the last song that was left in the plan no longer exists on YouTube.
- `youtube_unauthorized`: Google refused the refresh token, the OAuth client or the access token.
- `youtube_search_unavailable`: the song search, which uses no login, failed or was refused, and the run has not
  searched a single new song. Songs of earlier runs stay stored.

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

# Spotify playlist operations

Two systemd timers on the application server keep the festival playlists up to date. Their jobs are in
PostgreSQL. GitHub Actions only tests and deploys; no workflow refreshes playlists.

| Timer | Service | Work |
| --- | --- | --- |
| `festival-radar-collection-playlists-db.timer` | `festival-radar-collection@playlists-db.service` | Spotify, at minute 0, 10, 20 and so on |
| `festival-radar-collection-playlists-youtube.timer` | `festival-radar-collection@playlists-youtube.service` | YouTube Music, at minute 3, 13, 23 and so on |

Each start is delayed by up to five minutes at random. A run takes at most one job. A published lineup change creates
the job or [defers it](ingestion-persistence.md#playlists-after-a-published-line-up).
[Playlist provider workers](playlist-provider-workers.md) describes how the two providers share it and how
the YouTube quota works.

## Credentials and rotation

Never put a value in the repository, workflow output, issues, or pull requests.

**Spotify and setlist.fm.** The GitHub `production` environment holds the secrets `SPOTIFY_CLIENT_ID`,
`SPOTIFY_CLIENT_SECRET`, `SPOTIFY_REFRESH_TOKEN` and `SETLIST_API_KEY`. The `Deploy production` workflow writes them to
`/opt/festival-radar/shared/production.env`, and the services read that file at every start. Each deployment
replaces the file, so change a value in GitHub and not on the server.

**YouTube Music.** The worker reads two files. `YOUTUBE_MUSIC_CREDENTIALS_FILE` is the path of the OAuth client and
`YOUTUBE_MUSIC_OAUTH_FILE` the path of the token. The deployment sets neither variable. Look for a server setting,
such as a drop-in, with `systemctl cat festival-radar-collection@playlists-youtube.service`. The worker saves renewed
access tokens in the token file. `www-data` must be able to write it, and the installed unit allows writes only below
`/opt/festival-radar/shared`.

Rotate immediately after suspected disclosure or maintainer access changes, and otherwise at least every 90 days.
Record the rotation date, never the secret value, in the private operations log.

To rotate the Spotify client secret and refresh token together:

1. Create a new client secret for the existing app in the Spotify developer dashboard. Unless the previous secret
   leaked, keep it valid until step 5 when Spotify permits overlap: the website and the artist jobs use it too. Do not
   change `SPOTIFY_CLIENT_ID`, because the Spotify connections of visitors belong to that app.
2. On a trusted computer, authorize the playlist account with the new secret as described under
   [Auth](../README.md#auth). Take the `refresh_token` from `tmp/spotify_tokens.json` and delete that file afterwards.
3. Replace `SPOTIFY_CLIENT_SECRET` and `SPOTIFY_REFRESH_TOKEN` in the GitHub `production` environment.
4. Dispatch `Deploy production` for `main` and wait until it succeeds.
5. Run the check below, then remove the previous client secret.

A new `SETLIST_API_KEY` needs only steps 3 and 4.

The check runs in a root shell on the server. It asks Spotify for an access token, stores no token and
touches no playlist:

```bash
app=/opt/festival-radar
systemd-run --quiet --pipe --wait --collect \
  --property=User=www-data --property=Group=www-data --property=NoNewPrivileges=yes \
  --property=EnvironmentFile="$app/shared/production.env" --property=WorkingDirectory="$app/current" \
  --setenv=PYTHONPATH="$app/current/.python" --setenv=PYTHONDONTWRITEBYTECODE=1 --setenv=FESTIVAL_WORKER_STDIO=1 \
  /usr/bin/python3.13 scripts/spotify_gmm_2026/init_spotify_auth.py --refresh-only
```

It prints `"status": "refreshed"`. Rejected credentials end with an HTTP error from `accounts.spotify.com/api/token`.

To renew the YouTube token, run `init_youtube_music_auth.py` in the same way, with `--credentials` and `--oauth` set to
the two files. The [README](../README.md#youtube-music-auth) describes the OAuth client. The script gives the token
file mode 0600, so it must run as `www-data`.

## Reading the provider state

For missing playlists, open `Parser diagnostics` on the administration page. It lists each current festival whose
first artists were published more than seven days ago and that has no Spotify or no YouTube Music playlist. An entry
names the reason, the diagnostic of the last run and the next attempt. A festival without a job is listed too.
The commands below also show younger jobs and failed updates of existing playlists.

```bash
systemctl list-timers --all 'festival-radar-collection-playlists-*'
journalctl -u 'festival-radar-collection@playlists-*' --since '3 hours ago'
```

The first command shows no row or no `NEXT` time for a timer that is off.

A run normally writes one line with its `status`:

- `SUCCEEDED`: the provider finished this job.
- `IDLE`: no job was ready. Jobs may still wait for a retry or be held, or the provider is
  [paused](#reading-the-provider-state). It does not prove that the credentials work.
  `cover` in the same line is the result of a [playlist cover](playlist-provider-workers.md#covers).
- `UNFINISHED`: the run ended early without a failure, and the service does not count as failed. The `diagnostic` says
  why.
  - `spotify_discovery_checkpoint`: the progress is saved, and a later run continues the search. Until then the query
    below shows the job as `FAILED`. A long wait that Spotify asks for during the artist search has this reason too. The
    row `playlist-provider-quota:spotify:v1` then shows when it ends.
  - `youtube_discovery_checkpoint`: the same for the song search of YouTube Music. A large line-up needs several runs.
  - `spotify_plan_superseded`: a newer line-up publication already has its own plan.
  - `youtube_time_bound_reached`: the changes of a large playlist need more than one run. A later run adds the rest.
- `FAILED`: the `diagnostic` names the step and a reason, and the service counts as failed until its next run.
  - `spotify_unauthorized`: Spotify refused the login. Continue with the check above.
  - `spotify_rate_limited`: too many requests. `spotify_paused`: Spotify asked for a long wait. Start no extra run.
  - `spotify_not_found`: the requested item, usually the playlist, does not exist.
  - Other reasons of Spotify: see [Spotify failure reasons](playlist-provider-workers.md#spotify-failure-reasons).
  - `youtube_credentials_missing`: a login file of YouTube Music is not set, missing, empty or unreadable.
  - `youtube_unauthorized`: Google refused the login. Renew the YouTube token as described above.
  - `youtube_search_unavailable`: the song search of YouTube Music failed. Start no extra run.
  - `playlist_no_eligible_artist`: each act is excluded by its track policy or looks like a tribute act.
  - `playlist_rpc_failed` does not name the cause. Rule out rejected credentials with the check above.
- No `status`, only `playlist_worker_failed` with a stage and a reason: the run could not take a job or lost its lease,
  for example because another run held the process lock or the database was unavailable.

The log never contains the answer of a provider. To see all unfinished work, open the database with
`sudo -u postgres psql --no-psqlrc festival_radar` (the default name in `scripts/deploy/bootstrap-postgres.sh`) and run:

```sql
SELECT * FROM (
  SELECT DISTINCT ON (job."festivalSlug", publication."editionYear", wanted.provider)
    job."festivalSlug", publication."editionYear", wanted.provider, job.id AS job,
    job.status AS "jobStatus", job."retryAt" AS "jobRetryAt", job."leaseExpiresAt",
    COALESCE(state.payload->>'status', 'NOT STARTED') AS "providerStatus",
    state.payload->>'attempts' AS attempts, state.payload->>'retryAt' AS "retryAt",
    state.payload->>'diagnostic' AS diagnostic
  FROM "CatalogPlaylistRefresh" job
  JOIN "CatalogPublication" publication ON publication.id = job."publicationId" AND publication."lineupChanged"
  JOIN "Festival" festival ON festival.slug = job."festivalSlug"
  JOIN "FestivalEdition" edition ON edition."festivalId" = festival.id
    AND edition.year = publication."editionYear" AND edition."recordState" = 'CURRENT'
  CROSS JOIN (VALUES ('spotify'), ('youtube_music')) AS wanted(provider)
  LEFT JOIN "OperationalState" state ON state.key = 'playlist-provider:v1:' || wanted.provider || ':' || job.id
  WHERE publication.evidence->'providers' IS NULL OR publication.evidence->'providers' ? wanted.provider
  ORDER BY job."festivalSlug", publication."editionYear", wanted.provider,
    publication."createdAt" DESC, job.id DESC
) latest WHERE "jobStatus" <> 'SUCCEEDED' AND "providerStatus" <> 'SUCCEEDED';
```

Only the newest job of a festival edition counts. All times are UTC.

| State | What happens next |
| --- | --- |
| `NOT STARTED` | A run takes it. YouTube first waits for the Spotify song list. |
| `RUNNING` | A run works on it. If `leaseExpiresAt` has passed, the run died and a later run restores the job. |
| `FAILED` | It is retried after `retryAt`. |
| `BLOCKED` | It is held and not retried. |
| `jobStatus` is `FAILED` and `jobRetryAt` is empty | Both providers are held. |

A provider that is paused stays `IDLE` until the `resetAt` in its `OperationalState` row:

- `playlist-provider-quota:youtube_music:v1`: YouTube reported an exhausted quota.
- `playlist-provider-quota:spotify:v1`: Spotify asked for a long wait. The pause lasts at most 24 hours. The hourly
  statistics job waits as well.

## Failure alerting and recovery

The repository sets up no alert for these services. The festival page shows `Latest refresh failed`, or
`Not available yet: too few verified songs` if a first playlist has no eligible act or the search found no song.
Look at the administration page, the two services and the query above regularly and after every rotation.

- Pause the timers: run
  `systemctl disable --now festival-radar-collection-{playlists-db,playlists-youtube,artist-enrichment}.timer`. A run
  in progress continues. A deployment keeps a paused timer off and prints the command that starts it. If a failed
  deployment has left the timers off, this command is not enough: also delete the marker named in the next point.
- Timers are off after a failed deployment: a deployment stops the running timers and starts them again after its
  health check. If it fails and the previous release stays active, it
  [switches back on](production-deployment.md#failed-and-repeated-deployments) the timers that it had stopped. They
  can stay off until the next successful deployment if the active release is uncertain, if the deployment log lists
  `playlist and enrichment timers` after `NOT restored`, or if the new release is healthy but the log says
  `provider timer installation failed`. When the active release is healthy, `systemctl enable --now` with the same
  names starts them earlier. To keep a timer off instead, delete its marker
  `/var/lib/festival-radar-scheduler/rearm-pending-<job>`; the jobs are `playlists-db`, `playlists-youtube` and
  `artist-enrichment`.
- Failed jobs: correct the cause and wait for the next run after `retryAt`. The delay starts at one minute and doubles
  up to 24 hours. `systemctl start --no-block festival-radar-collection@playlists-db.service` starts one run now, but
  it does not shorten a delay. Do not change states, retry times or leases in the database.
- Rejected credentials: rotate them, then check the pages described under
  [Failed lookups during discovery](#failed-lookups-during-discovery).
- Rate limits and provider outages: leave the retry to the timers. Do not start extra runs.
- Unknown result of a playlist creation: the Spotify worker never repeats the request. It looks in the account for the
  playlist with `[festival-radar:<job ID>]` as its description and fails until it finds exactly one. The ID is that of
  the job that first tried to create it. It can be older than the job in the query. Never create that playlist by hand.
- Refused playlist creation: if Spotify answers this request with 400, 401, 403, 404 or 429, no playlist exists, and
  the next run after `retryAt` sends it again. Every other failure of the request, for example a timeout or a 5xx
  answer, is an unknown result.
- `BLOCKED`: only YouTube jobs get this state. The repository has no command that releases it. See
  [Reconciliation holds](playlist-provider-workers.md#reconciliation-holds).
- Acts missing from a finished playlist: no command plans it again. The next published lineup change does. If the acts
  were added later and their job was deferred, [queue it](ingestion-persistence.md#playlists-after-a-published-line-up).

Afterwards, open the festival page. The playlist link must work, and `Last recorded sync` must show the day of the run.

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
explicit live-repertoire bindings remain supported. The word comparison knows only Latin
letters and skips stop words. Names of which nothing remains there, such as "Кино" or
"The The", match only as the same exact credit.

This policy only changes future discovery. Frozen plans and unknown provider
operations remain immutable. Reconcile the existing generation and preserve its
year-scoped URL; never blindly replay or rewrite the old plan.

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
  deleted, and the whole search starts again after the normal growing retry delay. A YouTube Music search
  without any match fails as `youtube_discovery_empty` and is repeated in the same way.

Any other Spotify error while the follower counts are first read, and every Spotify error in a reviewed repertoire,
still stops the run without a plan. The worker retries it with that same delay. A resumed run takes the follower
counts from the checkpoint. There the same error, including 401 or 403 for revoked credentials, is a failed lookup
of that act, so a plan can still be frozen with acts missing. After an outage or a credential problem, check the
festival pages for `Lookup incomplete`.

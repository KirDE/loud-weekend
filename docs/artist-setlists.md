# Set lists on artist pages

The artist page lists recent shows with date, venue, city and a link to the set list on setlist.fm.
From these shows it ranks the songs that the artist played most often. The data comes from the job
`scripts/refresh-artist-setlists.ts`, which uses the reader of the
[recent-setlist mode](selection-playlist-safeguards.md#verified-recent-setlist-mode-455).

## Switch the job on

A deployment installs the timer but does not start it. Check two points first:

- The [terms of the setlist.fm API](https://www.setlist.fm/help/api-terms) must allow a stored weekly copy. They allow
  only non-commercial use, and they have two rules for the data: pass it to end users immediately upon receipt by the
  server, and keep cached copies only for short periods. This job stores each answer and shows it for 7 to 30 days.
  Read the current page and confirm that this is allowed. If it is unclear, ask setlist.fm before you start the timer.
- The key must allow 480 requests a day for this job, in addition to the playlist features that share it.
  setlist.fm shows the limits of a key in the account that owns it.

Then run `systemctl enable --now festival-radar-collection-artist-setlists.timer` as root on the server.
Later deployments keep this choice. To switch the job off, use `disable --now`. The pages hide the data 30 days
after its last check, but only a run deletes it. Without the job, delete the rows whose key starts with
`artist-setlists:v1:` from `OperationalState`.

## Which artists are read

Each hourly run sends at most 20 requests, at least one second apart. Artists with a coming festival appearance
come first, then the oldest check. An artist is due again after seven days (`setlistCheckDays`, which the page
also shows).

An artist without a verified MusicBrainz identity is skipped. The report counts the reasons:

- `noMusicBrainzIdentity`: no MusicBrainz ID is stored.
- `unverifiedIdentity`: an ID is stored, but the artist is not linked.
- `conflictingIdentity`: the ID is invalid or differs from the stored setlist.fm ID.

An artist whose request failed waits for a day, so that one artist cannot block the others. A rate limit or an outage
also ends the run. No later request of this job starts before the time in `Retry-After`. Personal playlists share this
pause with the job. The festival playlist worker uses the same key but has its own pacing: it neither sees this pause
nor sets it.

After an error the page keeps the last good set lists with the date of their check. Data older than 30 days is not
shown, and the next run deletes it.

## How the ranking counts

The [shared rule](selection-playlist-safeguards.md#which-recent-songs-count) selects the shows and the songs: the
latest eight shows of the last 365 days, and each song once per show. On the artist page this means:

- **Empty set lists:** the show is listed but does not count for the ranking.
- **Covers and taped music:** they do not count. A show with nothing else is treated like an empty set list.
- **Medleys:** setlist.fm writes them as "First Song / Second Song". Every song in it counts.
- **Solos:** setlist.fm lists an entry such as "Drum Solo" like a song. It counts and can appear in the ranking.
- **Guests:** a song played with a guest counts. Appearances as a guest belong to the set list of the other band
  and are not read.
- **Spellings:** titles that differ only in case, accents, punctuation or a note in brackets are one song.

The page shows the ranking only if at least three shows count and a song was played at two of them. It names the
period and the number of shows, and lists up to ten songs. It links to setlist.fm and to every set list, as the
terms require. Do not add `nofollow` to these links.

## Report

Each complete run replaces `shared/collection-jobs/artist-setlists/latest.json`:

- `updated`, `failed`, `fresh` (checked in the last seven days), `waiting` (failed in the last day), `deferred`
  (due, but left for a later run) and `skipped` add up to `total`.
- `stopped` says why due artists were left: `requestLimit`, `rateLimit`, `unavailable` or `missingKey`.
- `catalogue` counts the artists with a stored check and those with at least one recent show.

The report and the log never contain the API key. A failed run writes its reason to the journal and keeps the
previous report: `journalctl -u festival-radar-collection@artist-setlists.service`.

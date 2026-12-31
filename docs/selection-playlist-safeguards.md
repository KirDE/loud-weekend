# Verified user-selection playlists (#423)

The [playlist page](../app/planner/playlist/page.tsx) of the planner sends canonical artist slugs and exact festival/edition identities.
Before any provider activity, the server checks that every edition is current
and not on hiatus, and every artist belongs to at least one selected published
lineup. Artist selection and policy bindings are keyed by identity, not display
name. The older display-label request remains supported for compatibility;
labels with multiple canonical name/alias matches stay unresolved. A LINKED flag alone is insufficient: the existing
verifiedSpotifyArtistId requires a unique provider identity and agreeing verified
Spotify link. Explicit reviewed repertoire bindings are loaded through the same
database validator used by the festival engine; invalid bindings fail closed.

An edition without listed artists stays selectable, so its artists join the
selection once they are published. The playlist page marks it in the festival list
and names it below the list while it is selected. Hiatus and missing editions keep
their own labels and stay disabled; an edition whose acts are all shared with
another selected festival is not marked. When every artist is deselected, the
page says so instead of leaving a bare zero.

The page lists the selected, the saved or all festivals. The search covers all of
them. A selected festival that the list does not show stays selected, and the page
always shows how many are selected.

An artist name is never proof of identity. Ordinary candidates come from the
pinned artist's top tracks and must credit that exact ID as primary.
Composite live acts additionally use their reviewed participant top tracks and
reviewed album tracklists, hydrate full track credits, and apply the existing
eligible_track anchor/release/collaboration policy with a reviewed primary ID.
Unrelated solo/other-project repertoires are not fallback identities.

Spotify removed top tracks for apps under its rules of February 2026: apps of the
Personal tier (formerly Development Mode) created from 11 February 2026. Older apps
follow on a date that Spotify has not announced. The planner needs no setting for this.
When Spotify refuses a top-tracks request with HTTP 403, a track search by the
artist name replaces top tracks for the rest of that selection. One search returns up
to ten tracks per artist, and only tracks that credit the verified artist ID stay.
An artist without such a track is left out and named to the visitor. When no selected
artist has one, the visitor reads that instead. The festival playlist worker still
needs top tracks.

The tier and the creation date of the production app are not recorded yet. The owner
reads both in the Spotify developer dashboard and records them here.

track_policy.py contains the existing pure festival name, primary/family,
duration, version and canonical-song safeguards. festival_playlists imports the
same functions rather than maintaining a copied Node policy. The selection RPC
imports only pure modules, accepts hydrated public track metadata via stdin and
returns eligible URIs in deduplicated artist rounds according to the selected mode. It performs no network,
provider writes, cache/report files or live setlist.fm lookup. Quick discovery selects one track, Preview up to four and Deep Dive up to eight.
These modes use eligible top/reviewed album tracks without claiming setlist evidence. Composite
release scoping and global URI/canonical-song dedup are shared safeguards, not an
identity merge.

The existing bounded JSON IPC (PLAYLIST_PYTHON, default python3) is reused. No
tokens are sent to Python; Spotify reads and final playlist writes stay in the
authenticated request using the user's token. Discovery/validation finishes
before a playlist is created. Missing/ambiguous identities stay in unresolved, and
so does an artist whose linked Spotify ID was removed (HTTP 404);
zero eligible tracks, provider/schema or policy failure creates no empty
playlist. Every request to Spotify ends after ten seconds, and no write is repeated.
A 4xx answer to the creation request means that no playlist exists, and the visitor
reads that. A creation without a clear answer and every failed track write stay
unconfirmed: the visitor is asked to check Spotify before trying again.
The saved local selection is unchanged. Alongside the plain-text export,
the versioned JSON export carries public artist slugs, disambiguating labels,
and selected festival slugs/edition years. Neither export includes account or
provider credentials.

`npm run test:data` checks these rules with synthetic provider responses and the real
policy RPC, `npm run test:catalog-db` with a disposable PostgreSQL database.


## Which recent songs count

Festival playlists and the recent-setlist mode rank the songs of an act by its recent shows:

- The latest eight shows count. Their date must be valid, at most 365 days ago and not after today (UTC).
  Future shows and shows without a date are skipped.
- A song counts at most once per show. Spellings with the same canonical title, such as "Song" and
  "Song (Reprise)", are one song.
- Taped music does not count.
- Covers count only in festival playlists. A cover gets a place there only if the band recorded it itself:
  like every other song, it needs a Spotify track that passes the safeguards for this act.
  For an act with a verified Spotify ID the title may carry a note such as "(Other Band Cover)".
- A festival playlist takes only a Spotify track with the title of the played song. Additions in brackets,
  a remaster mark and a note after the last " - ", such as "Single Version", do not matter.
  Without such a track the song gets no place, and the next played songs and top tracks fill the playlist.

Both read the set lists of the act's [verified MusicBrainz ID](#verified-recent-setlist-mode-455). Only festival
playlists also search setlist.fm by name: for an act without this ID and for the `setlistArtist` of a
[reviewed repertoire](spotify-repertoire-profiles.md).

The [ranking on artist pages](artist-setlists.md) uses the songs of the recent-setlist mode.

`extract_recent_songs` in `festival_playlists.py` applies the rule to festival playlists and
`lib/catalog/recent-setlists.ts` with `selection_tracks.py` to the recent-setlist mode.
`tests/fixtures/recent-songs.json` checks both sides.
A changed rule applies to new discovery only. Frozen plans stay as they are, and an existing playlist changes
with its next normal refresh.

## Verified recent-setlist mode (#455)

The fourth mode selects up to eight eligible tracks per artist, ranked by the
[rule above](#which-recent-songs-count). It intersects the existing bounded Spotify candidate pool
with verified recent song names; it does not search for identities or promise a
complete Spotify catalogue search. All existing primary-ID, reviewed repertoire,
version/tribute/karaoke, duration and global URI/canonical-song filters still run.
Missing matches stay unresolved; popular
tracks never stand in for missing setlist evidence. Zero matches creates no
playlist, with a localized message and the existing export fallback intact.

Only a LINKED canonical artist with one reviewed MusicBrainz MBID can identify
the provider endpoint (which uses MusicBrainz IDs). An optional setlistFm identity
must agree; conflicting or duplicate provider identities stay unresolved. The authenticated request can collect its
first setlist.fm page using the existing protected SETLIST_API_KEY. It verifies
all returned artist IDs, bounds the response to 1MB and retains only songs that
count, at most 100 per show. Public Artist.recentSetlists descriptors are not song
proof and are not modified. No unreviewed identity or catalogue facts are published.

Validated evidence is cached for 24 hours in OperationalState under
recent-setlists:v1:<canonical-id>:<mbid>. Identity changes invalidate the binding;
expired/future/malformed cache cannot drive selection. Fresh cache works without
a provider key; a cold artist without a key remains unresolved. No filesystem
cache, new worker, timer or migration is introduced. Neither provider keys nor
user tokens enter cache payloads or the pure Python selection RPC.

Each request starts at most eight cold reads within a 15-second start budget,
with an eight-second fetch timeout. Reads are paced at least 1.05 seconds apart.
An atomic leaseExpiresAt reservation on recent-setlists-api-v1 coordinates web
processes; busy slots are not loop-polled. The same row retains provider
Retry-After backoff across requests without shortening longer existing backoff.
Cache hits need no provider reservation. This provider budget does not alter
Spotify's existing 250-artist/50-festival limits. Quota and unavailable-evidence
responses have distinct EN/DE/RU statuses; uncertain Spotify writes retain the
existing check-before-retry behavior.

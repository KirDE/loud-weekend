# Artist enrichment publication

The hourly `artist-enrichment` job (`scripts/enrich-artists.mjs`) looks up catalogue artists
in MusicBrainz and fills missing identities, origins and genres. It never replaces a stored
value. Then it checks the [official links](#official-links).

If an artist has a verified Spotify identity and no MusicBrainz identity, the job asks MusicBrainz which
artist the Spotify address belongs to. It accepts the answer only if it names one artist whose name or alias
is the catalogue name. The job searches by name for all other artists, and when MusicBrainz knows no
artist for the address.

## Batches

Each run checks at most 100 artists, never-checked artists first, then the oldest check. The
order and the limit come from [`lib/catalog/artist-batch.ts`](artist-lineup-sorts-spotify-stats.md).
The publication stores the check with each artist, so the next run continues with the others:

- `Artist.enrichmentCheckedAt` is the time of the last completed check.
- `Artist.enrichmentReason` says why it established no identity, for example `no_exact_match`,
  `multiple_exact_matches` or `truncated_provider_search`. It is empty for a resolved artist.
  Three reasons concern the Spotify address: `multiple_spotify_address_artists`,
  `spotify_address_other_name`, and `unknown_spotify_address` if the search by name did not help either.

A resolved artist is checked again after 90 days, an unresolved one after 30. An artist that only the search
by name has failed to resolve is due at once when it has a verified Spotify identity. The artist page
names the interval and the date only for a resolved artist.

Requests keep a distance of 1.1 seconds. A run waits up to 60 seconds if `Retry-After` asks for it.
A longer wait ends the run, and later runs send no request before that time. MusicBrainz refuses requests with
503 and a wait of a second while all its users together send too many. After such a wait of up to 5 seconds the
job asks again, up to 10 times. Other temporary failures end after 4 attempts.

A run ends after 15 minutes. The profiles, the [links](#official-links) and the
[media](#pictures-and-biographies) get 5 minutes each, and a step also gets the time that the steps before
it have left. When an artist gets no usable answer, the run continues, and `enrichmentRun.failedChecks`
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
MusicBrainz identity only if that link came through the same MusicBrainz artist, or if MusicBrainz names
the artist for the Spotify address. The audit entry then has the address as `spotifyAddress`. Result/cache/provenance
hashes invalidate a previous receipt when evidence changes.

Bounds of one batch: 1000 profile/review entries, 10 MB serialized evidence, bounded object depth
and string length; credential-bearing evidence is refused without being echoed.

## Official links

Each run checks the website and the social profiles of at most 40 artists: never-checked artists first, then
the oldest `Artist.linksCheckedAt`. An artist is due again after 14 days, or after one day while one of its
links is withdrawn. The job requests the public addresses of every artist.

It looks for new addresses only if the artist has a verified Spotify identity and a MusicBrainz ID. It
publishes an address without a review only if all of this is true:

- The MusicBrainz artist names the verified Spotify artist. The stored MusicBrainz ID alone is not enough,
  because it can come from an equal name.
- The MusicBrainz artist names the address, and so does the Wikidata item of the artist. MusicBrainz must
  link exactly one item, and the item must state exactly this MusicBrainz ID.
- The Wikidata statement is current. It does not count if all its references name MusicBrainz.
- Both sources agree on no other address of the same kind. The kinds are the website, Instagram,
  Facebook, X, TikTok and YouTube.
- The address works.

Every other address that MusicBrainz names stays unverified for the editorial review. The artist editor
suggests such a website in the field of the official URL and lists the social profiles.

[`artist-link-sources.ts`](../lib/catalog/artist-link-sources.ts) gives each address one HTTPS spelling without
tracking parameters. It ignores addresses with other parameters and pages that are not a profile. Only an
`official homepage` of MusicBrainz counts as a website. A `social network` address on any other network is ignored.

The job requests each public address and each new one once per check:

| Answer                                                      | Artist page                                       |
| ----------------------------------------------------------- | ------------------------------------------------- |
| 404, 410 or unknown host                                    | Leaves the link out (`withdrawnReason` is `gone`) |
| Redirect to another site or network, which is not requested | Leaves the link out (`foreign`)                   |
| Server error, timeout or invalid certificate                | Stays as it is; a new link waits (`unknown`)      |
| Any other answer, also a refusal such as 403 or 429         | Shows the link                                    |

A link returns as soon as a check finds it working. A deleted profile is not recognized if its network
answers with a login page.

An automatic link also leaves the page when the sources no longer agree on it. So a profile that changed in both
sources is replaced, and one that changed in only one of them waits for the review. If MusicBrainz merges the
artist into another one, its answer has another ID: the automatic links leave the page until the stored ID is
corrected.

The rule never changes an editorial decision. If an editor has queued, approved or rejected the website of an
artist or a profile on one network, the rule leaves that website or network alone. This also counts for decisions
about a record that was later [joined](../README.md#two-records-for-one-act) into the artist. If the artist
already shows the rejected address as an automatic link, that link leaves the page and waits for the review. An
approved link stays approved, but the page leaves it out while the address is `gone` or `foreign`, and a withdrawn
website is no source for a biography or a profile. To replace a wrong automatic website, submit the right one in the
artist editor. Correct a wrong automatic profile in MusicBrainz or Wikidata.

Each change has the audit entry `ARTIST_LINK_PUBLICATION` with the addresses of both sources and the answers.

## Pictures and biographies

After the links the job reads a picture and the first sentences of the Wikipedia articles for up to 40 artists.
An artist is due again after 14 days (`Artist.mediaCheckedAt`). The identity rule is that of the
[official links](#official-links): MusicBrainz must confirm the Spotify artist and link exactly one Wikidata item,
and this item must state exactly this MusicBrainz ID. An artist that loses this identity also loses the media.

- **Picture:** the image of the Wikidata item from Wikimedia Commons, only under a public-domain, CC0, CC BY,
  CC BY-SA or attribution licence that is known completely: licence, address of a CC licence and, unless it is in
  the public domain, the author. A file with a doubt about its licence, or with a credit that is too long to
  show in full (500 characters), is refused. The page serves its own copy
  with at most 640 pixels, so the browser of a visitor does not contact Wikimedia. The caption names the author,
  the licence, the source and that the picture was resized.
- **Text:** at most about 480 characters in complete sentences from the English, German and Russian article,
  under CC BY-SA 4.0 with a link to the exact revision. The page shows the text in its language, else the
  biography of the editors, else the English text with a note.

Everybody can edit these sources. Therefore nothing younger than 24 hours is copied: a changed Wikidata item or
file waits, and an article gives its newest revision that stood for a day and was not reverted. The German
Wikipedia shows an edit of a new or unregistered author only after a review, so only the reviewed revisions of a
German article count. A failed request changes nothing.

Each change has the audit entry `ARTIST_MEDIA_PUBLICATION`. After a complaint, take the picture and the texts of an
artist off the site with the command below. The job then leaves this artist alone until somebody runs it with
`--allow` instead of `--reason`. Browsers can keep a picture for one day.

```sh
npm run artists:withhold-media -- --artist=<slug> --actor=<name> --reason="<why>"
```

## Operation

`festival-radar-collection-artist-enrichment.timer` starts the job at minute 47. A deployment switches
the timer off and on by the same rules as the
[playlist timers](spotify-playlist-operations.md#failure-alerting-and-recovery). After each complete run
`shared/collection-jobs/artist-enrichment/latest.json` contains:

- `checked`, `failed`, `deferred` (due, but left for a later run) and `changed` fields of this run,
  and `pausedUntil`, the end of the last long wait that MusicBrainz or Wikidata asked for;
- `catalogue`: all artists, how many are checked and resolved, the unresolved ones by reason, and how
  many have genres and an origin;
- `links`: `checked`, `failed` and `deferred` artists, those with a `changed` link, and how many artists have
  a public website (`withWebsite`) and a public social profile (`withSocialProfile`);
- `media`: the same counts for pictures and texts, and how many artists have a picture (`withPicture`) and a text
  in each language (`withText`). `deferred` also counts artists whose Wikidata item or picture
  changed in the last day.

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

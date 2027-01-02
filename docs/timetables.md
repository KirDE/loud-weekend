# Verified stage timetables

Timetables are published only from a reviewed official-festival source. The
catalog intentionally stays empty until a schedule exists for the tracked
edition, instead of guessing times from posters or third-party listings. Until
then the festival page has no timetable section. The section returns for a visitor
whose saved performances are no longer listed, so that they can be removed.

Prepare an input document outside the repository:

```json
{
  "festivalSlug": "wacken-open-air",
  "editionYear": 2027,
  "entries": [
    {
      "date": "2027-07-28",
      "stage": "Faster",
      "start": "18:30",
      "artist": "Artist name",
      "timeZone": "Europe/Berlin",
      "status": "scheduled",
      "sourceUrl": "https://www.wacken.com/...official-schedule...",
      "observedAt": "2027-07-01T10:00:00.000Z"
    }
  ]
}
```

Validate without changing tracked data, then import atomically:

```bash
npm run timetables:import -- --input=/path/to/reviewed.json --check
npm run timetables:import -- --input=/path/to/reviewed.json --apply
npm run test:data
npm run build
```

The importer rejects invalid calendar dates and IANA timezones, non-official
source hosts, entries outside announced festival dates, duplicate rows, and
two scheduled artists assigned to the same stage slot. A cancellation is kept
as an explicit row so the public timetable does not silently erase a change.
All entries for one festival must use the same timezone.

`date` is the calendar date of the start, also after midnight. For a set at 00:30 that
the official page lists under 30 July, enter 31 July. A set that starts before 06:00
belongs to the previous festival day: the site lists it at the end of that day with its
own date, and it may start on the day after the edition ends. A set before 06:00 on the
first day of the edition is therefore refused. `festivalDay` in `lib/timetables.ts` owns
this rule. `public/sw.js` and `public/offline-trips.mjs` repeat it, because they cannot
import it.

An applied change also writes a publication and an audit entry with all rows before
and after it, in the same transaction. The edition history then shows "Timetable
updated". The first timetable of a current edition creates one "Timetable published"
[alert](notifications.md). Later versions and archived editions create none. A
preview or a repeated import records nothing. If only the observation times are newer,
the import stores them without a publication.

A source is official when it is an HTTPS page on the host of the festival's
stored official address, without a user name, password or port. The host with
and without `www.` is the same site; every other host or subdomain is refused.
The timetable and lineup-by-day imports, the data-quality figures and the
public edition history share this rule from `lib/official-site.ts`. A
lineup-by-day source must also have no query or fragment.

Use the optional window only when the official schedule gives the end time
(or start and duration) for that same performance and edition. Supply both
startsAt and endsAt as ISO 8601 instants with an explicit offset or UTC Z;
the start instant must match the row's local date, clock time and IANA
timezone. For overnight sets include the actual next date in the end instant.
Leave the window absent for cancelled sets, schedules with only a start time,
or ambiguous local times whose UTC offset cannot be verified. Do not infer an
end from the next performance, slot spacing or artist billing.

After import, visually compare every date, stage, local time, artist and
cancellation with the official source. Production verification is complete
only after the merged deployment displays a populated representative festival
and its source link returns successfully.

An optional organizer performance ID (sourcePerformanceId) must be a stable,
public ID for that specific performance in that edition. Artist names, stage
and start-time combinations, and row positions are not stable source IDs. If
the organizer does not publish a stable ID, omit it and do not try to match
later versions automatically. For an already identified performance, retain
the same ID on verified moves or explicit cancellations. Reusing the ID for a
different artist, switching the organizer hostname, omitting that row, or
replacing it from an older observation
fails the import without modifying the existing timetable.

## Official lineup by day

A day allocation is independent of a stage timetable. Publish an allocation
only after confirming that the festival's official announcement names the
canonical artist and the date for the **selected edition**. An undated lineup,
poster order, or another year's announcement cannot provide an allocation.
Use calendar dates at the festival, not timestamps converted to the editor's
timezone. An artist can appear on several published dates.

The festival page then offers a choice of the day next to the search in the line-up. "All days" shows the bill in
the order of the source. A day, or the line-up by day, shows the official source of the days.

### From the pages of a source

A source can have two small programs that read the days from the pages that its recipe collects. After every
successful check of the source the server runs both on the captured pages of that check. They request nothing, and
their result never changes the result of the check. If both find the same days, the server publishes them as
described below for the import. An administrator, also the [operator on the
host](production-deployment.md#administrator-automation-on-the-host), manages the programs with three operations
of `POST /api/admin/importer-recipes/`:

- `previewLineupDays` with `sourceId`, `program` and `verification` runs new code on the newest captured pages. It
  changes nothing and returns the acts of each day.
- `storeLineupDays` with `sourceId`, `expectedRevision` (0 for the first one), `code` and `reason` does the same,
  stores the code as the next revision and publishes the days. `code` has `program` and `verification`. With
  `null` it switches the reading off, and the published days stay.
- `inspectLineupDays` lists all sources with the time and the outcome of their last reading. With a `sourceId` it
  also returns the code.

Both programs define `parse(input)` like the program of a [recipe](ingestion-persistence.md#one-recipe-engine) and
return this object. Write them independently of each other, for example one on the markup and one on the text.

```json
{
  "editionYear": 2027,
  "sourceUrl": "https://festival.example/2027/lineup-by-day",
  "acts": [{ "artist": "Sample Act", "dates": ["2027-08-01"] }]
}
```

`sourceUrl` is the captured page with the days. Leave out an act without a published day. An act may appear once
for each of its days. Never take a day from the order of the names.

The outcome is one of these:

- `changed` or `unchanged`: the days are published. `unknown` lists names that the published line-up does not
  have. They get their day with the first check after their publication. `withoutDay` lists the published acts
  without a day.
- `held`: the published days stay, because a day is outside the edition, the edition has no dates, the page is not on
  the official site, or fewer than half of the acts with a day from this page still have one.
- `failed`: the published days stay, because a program failed or the two disagree. `reason` names the cause.

An act whose day disappears from the page loses it. A reading withdraws only days that came from the same address: a
reviewed day from another official page stays until the read page names a day for that act or a person withdraws it.
After the organizer moves the page to a new address, an act that the new page omits therefore keeps its old day. An
act that a person has recorded as cancelled stays cancelled.

### From a reviewed document

Prepare an input document outside the repository. This example is synthetic:

```json
{
  "festivalSlug": "sample-festival",
  "editionYear": 2027,
  "startDate": "2027-07-31",
  "endDate": "2027-08-02",
  "sourceUrl": "https://festival.example/2027/lineup-by-day",
  "observedAt": "2027-07-01T10:00:00Z",
  "entries": [{ "artistSlug": "sample-act", "dates": ["2027-08-01"], "status": "announced" }]
}
```

Use `npm run lineup-days:import -- --input=/path/to/reviewed.json` to preview.
An authorized catalogue operator can add `--apply` after review. The importer
does not fetch or interpret the source. The range must match the edition,
and the document affects only its explicit artists. An empty `dates` array
withdraws a known assignment without inventing a replacement; record an
official artist cancellation with `status: "cancelled"`. An announced allocation
requires an announced artist on the edition roster. An existing cancellation can
still be corrected after the artist is removed from the roster. Each changed record
requires a newer source observation and writes a before/after audit in the
same transaction. Replaying the same document is a no-op.

A cancellation here does not change the roster. While the roster still announces the
act, the festival, exact-year and artist pages keep it in their lists with the word
"Cancelled". The number of acts on the festival page, the number of festivals on the
artist page, the preview image and the search engine data leave it out. Acts can share
a name, so the festival pages mark a name only when no act of that name plays. Result
cards and playlists use the roster alone.

Apply the additive migration before running the new application code. No
allocations are backfilled. If edition dates are corrected, allocations for
the old range are hidden until reviewed for the new dates. Rolling back the
application leaves the independent allocations and audit history intact.

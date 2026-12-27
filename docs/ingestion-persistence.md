# Ingestion persistence operations

PostgreSQL is the system of record for every ingestion run, attempt, immutable candidate,
bounded evidence excerpt and normalized diff. A [server timer](runtime-ownership.md#current-workers)
starts `scripts/ingest-festivals.mjs`, which refuses to run without `DATABASE_URL`.

The [daily database backup](production-deployment.md#daily-database-backup) includes these tables once
the operator has switched it on. Run and candidate metadata is retained indefinitely for audit lineage.
Evidence excerpts are limited to 2,000 characters and must not contain credentials or user data.
Full pages are kept only as [sealed captures](#universal-importer-configuration-and-replay) with an expiry.
Before it claims a source, the importer deletes expired capture bodies. No job deletes evidence
excerpts. Review/publication rows must never be rewritten;
new decisions supersede prior candidate versions.

The **Published changes** section of a festival page reads its details from these rows: the changes recorded in
the publication, its affected artists, or the diffs of the candidate it published. An administrator publication
records the values and acts it actually replaced.
A publication without complete, valid details shows only the changed category. Never derive a missing earlier
value from the current catalogue.

A source is due when `FestivalSource.nextRunAt` is empty or has passed. A scheduled check stores its next time
there, from `cadenceSeconds` or the backoff after a failure, so scheduling survives deployments. The public check
date is `IngestionAttempt.endedAt` of the newest run that
[proves the source](ingestion-health.md#public-source-checks).

For bounded, read-only agent triage exports and the independent verification workflow,
see [Agent-owned ingestion review queue](ingestion-agent-review.md).

## Published facts without a collector

The site still shows published overview facts of an edition and reviewed ticket categories.
No collector writes new ones. See [ticket categories](ticket-states.md). Organizer terms,
[pauses of an edition](design/festival-hiatus-display.md) and
[camping and arrival guidance with the venue point](verified-camping-facts.md) come from recipes.
Without a stored venue of the edition, the map labels the city coordinates as approximate.

An arrival fact covers one kind: the venue, the nearest station, shuttles, shuttles from railway stations,
parking or arrival by camper. Its heading only names the kind. A price or condition belongs in the description.
Do not restore a release that does not know the kind of an approved fact: it can show neither the page of
that festival nor any page with the festival comparison.

## Archived editions

Name, country, city, website and coordinates belong to the festival, and a publication changes them for the
current and the tracked editions. When an edition becomes `ARCHIVED`, a database trigger copies these values into
`EditionArchivedFestival`, and every public reader prefers that row. A publication never changes it. To correct a
past edition, change its own row in a separately reviewed step. The trigger removes the row when the edition
leaves the state `ARCHIVED`. Genres and the logo are still shared by all editions.

## Opening the next edition

Every recipe check of a current edition also looks for the following year on the registered page. It prepares a
festival submission when one short visible text names the festival and a complete date range of that year.

- The page must be at or below the official address of the festival.
- The range gives the days, the month and the year, for example `12.–14. Juli 2028` or `12.07.2028 – 14.07.2028`.
  The year can also come first: `2028 m. liepos 12–14 d.`, `2028. gada 12.–14. jūlijs`, `2028. július 12–14.` or
  `2028-07-12 – 2028-07-14`. Month names can be in any language listed in
  `lib/ingestion/next-edition-announcement.ts`. A range with weekdays between the days is not recognized. The start
  may differ by up to six weeks from the same date of the current edition.
- A year belongs to one date only. Between two years, as in `2027 liepos 12–14, 2028`, Lithuanian and Hungarian
  month names take the first year. English and other names take the second one, as in `since 2009. July 12–14, 2028`.
- A year alone, a copyright year, a ticket teaser, navigation, footers and hidden text prepare nothing. Neither do
  two different ranges.
- The current recipe does not have to accept the page. A page that could not be collected is not read.

The submission is pending, and its note is the excerpt from the page. The same announcement never creates a second
one, also not after a rejection. Other dates do.

For an announcement that is not recognized, use the public form and add the evidence by hand. The form returns the
earlier submission for the same name, year and site. If that one is rejected or already linked, write the year after
the name and send the form again.

Approve the submission in the console and then publish the edition. The dates are evidence only; the recipe of the
new edition supplies them. What happens depends on the current edition:

- **Still to come.** It stays current, and the new edition is tracked. An edition without dates counts as still to
  come until its year has ended. After the last day the next check prepares a second submission, or a person sends
  one with the form. Publish it. The server refuses to link it to the tracked edition, because a link changes nothing.
- **Over.** It becomes `ARCHIVED` and keeps its facts, line-up and playlists. The page of its year goes on
  showing them, with the last recorded playlist numbers. The new edition becomes current. The
  enabled sources move to it, and their recipes are deselected. The last recipe of each source is registered again as
  a new revision for the new year. Review and select it through the [recipe API](#administrator-recipe-api), because
  nothing checks the source before that. There is no new revision if the recipe names the old year in a link pattern.

Only an administrator can replace an edition. The request ends with 409 while a source check or a playlist job of the
festival runs. Repeating a successful request returns the same edition. No operation makes an archived edition
current again. Open the years in their order: a tracked edition of a skipped year stays tracked.

### What the review agent may accept

An agent may decide these submissions only if the operator gives it the requests below through the automation account
(`scripts/admin-operator.mjs`). The server refuses a publication by this account with 403 unless

- the importer prepared the evidence and nobody has replaced it;
- the evidence is at most seven days old;
- the new edition is the one of the following year;
- the current edition has a start and an end date.

The agent must also read the excerpt and the page. It leaves the case to a person if they mention a cancellation, a
pause, another festival or a sale period. It never adds evidence of its own to get a case accepted.

`GET /api/admin/` lists the pending submissions. The `FOLLOW_ON_EDITION_STAGED` entry of `audit` has the evidence, and
its `id` is the `draftId`. Send `{ "decision": "approve" }` to `/api/admin/submissions/<reference>/`, and then
`{ "action": "publish", "draftId": "<id>" }` to `/api/admin/submissions/<reference>/follow-on/`.

## Source notes on edition pages

An edition page lists its stored `EditionProvenance` notes together with the newest published change of each
field. `lib/catalog/field-changes.ts` reads that change from its `CatalogPublication` receipt and shows the
field, the public source page and the observation time of that field's own evidence. Excerpts, capture
addresses and administrator drafts stay private. Candidates without a publication are never read, so a
pending review or a preview changes nothing here.

An accepted check that confirms published dates of its exact edition stores one note for each confirmed date,
with the public source page and the observation time but no excerpt. This covers an acknowledged date or
program check and an approved linked admission review. A later check of the same page moves the time of that
note and adds no other. Dates without a note stay published: see
[published dates](calendar-subscriptions.md#published-dates).

An approved date correction or signed roster decision of a program stores a note for each changed field. When its
evidence comes from a page for readers, the note links that page, and a date note shows the excerpt. Evidence from
a data file, or from an address with request parameters, leads to the registered page of the source without the
excerpt. If that page is not for readers either, the change is published without a note. `lib/public-page.ts`
decides which address is a page for readers. The complete evidence stays in the private candidate.

`lib/edition-source-notes.ts` marks a note as earlier once a newer observation covers its field. Notes about
the whole roster or both dates age with any change to a part of them. This does not rewrite the stored note.

## Playlists after a published line-up

The [playlist workers](playlist-provider-workers.md) work only on queued jobs. A line-up publication has at most
one job. An automatic job is stored in the same transaction as its publication.

| Line-up publication | Playlist job |
| --- | --- |
| Import, also after an approved date change | Queued, unless its ticket facts came from a [public inventory](#public-inventory-as-the-last-page) |
| Administrator edit, or approved [dated cards](#administrator-recipe-api) | Queued |
| Any other signed line-up or roster decision | Queued for a first line-up. Later additions are deferred |

A first line-up means that the edition had no line-up entry, not even a cancelled one, no earlier line-up
publication for its year and no playlist of its own.

Nothing starts a deferred job by itself. An administrator queues it for the line-up as it is, with the
[host operator](production-deployment.md#administrator-automation-on-the-host):

```bash
operator POST '/api/admin/playlists/<slug>/?year=<year>' </dev/null
```

- `queued`: the newest line-up of this current edition has a job now. If its finished job was for one provider
  only, the new job is for the other one. The audit entry `PLAYLIST_REFRESH_QUEUED` names the administrator, the
  publication and the job.
- `waiting`: an earlier job is not finished. It keeps its lease, hold and waiting period, and no job is added.
  A held job is not retried by itself. See
  [Reading the provider state](spotify-playlist-operations.md#reading-the-provider-state).
- `finished`: the newest line-up already had a job for each provider. It is not planned again.

A 404 means that the festival has no current edition for that year, or that this edition has no announced
artists. A 409 means that no publication recorded its line-up.

## Effects of each catalogue writer

`createPublication` in `lib/catalog/publication-effects.ts` stores every catalogue publication and applies its
effects in the same transaction. A writer states all four effects: a value, or `none` with a reason. The receipt
keeps these reasons in `omittedEffects`. Earlier receipts have null there. A change to a writer also updates this
table.

| Writer | Source note | Source clock | Festival alert | Playlist refresh |
| --- | --- | --- | --- | --- |
| Automatic import | no, read from the candidate | yes | yes | yes, except inventory sources |
| Approved date correction of an import | corrected dates | yes | yes | yes, except inventory sources |
| Signed roster decision | yes | yes | yes | only for a [first line-up](#playlists-after-a-published-line-up) |
| Line-up decision with the `scopedLineupAdditions` scope | yes | yes | yes | yes |
| Other reviewed line-up addition | yes | no | yes | only for a first line-up |
| Admission or date decision | yes | yes | yes | no |
| Operator request for a [missing provider](#playlists-after-a-published-line-up) | no | no | no | that provider only |
| Administrator change | no, read from the receipt | yes | yes, except corrections | yes |
| Organizer, camping, arrival or venue decision | no | no | no | no |
| Import of line-up days | no | no | no | no |
| Import of a stage timetable | no | no | first timetable of a current edition | no |

The source clock is the time of the last observation of an edition and never moves back. An alert needs a change
with a supported event type, and a playlist refresh needs a changed roster. Every writer that adds an artist also
serves the [followers of that artist](notifications.md), except for a change that the editor marks as a correction.
An act alerts the followers of a festival once per edition, whichever writer adds it. A line-up decision for an
archived or hidden edition alerts nobody.
[Administrator alerts](notifications.md#approved-administrator-changes) can wait for a second decision. The first
receipt keeps the wait as its reason in `omittedEffects`, even after the alert was sent.

## Universal importer configuration and replay

Recipe v1 is a versioned data format for authorized source operators.
The shared engine owns its bounded operations, input checks and output semantics.
A source binding owns the exact registered HTTPS origin, edition and permitted
routes; a recipe revision owns the document order, selectors and JSON paths.
A binding can also state whether these pages show the [full lineup or an excerpt](ingestion-health.md#lineup-pages).
Registering a draft does not configure a worker or change source cadence.

The internal draft repository requires an administrator identity and an exact
registered source and edition. It appends an immutable binding/recipe pair and
an audit receipt in one transaction. Each edit appends a different draft
revision without changing previous pairs. The draft revision selects the exact
pair; the binding and recipe each keep their own revision. Within a source,
reusing a component ID and revision requires identical content. Changing a
selector can reuse the binding, and changing a binding can reuse the recipe.

### One recipe engine

The importer runs declarative recipes and stored programs. The [decision](https://github.com/KirDE/loud-weekend/issues/1205)
is to keep only stored programs. A rollback to a declarative recipe is not a permanent requirement.

Do not add options to the declarative recipe format. Cover a new page with a stored program.

Remove the declarative engine in this order:

1. Count the selected recipes and rollback targets of each engine with
   [`due-health`](ingestion-health.md#sources-per-recipe-engine).
2. Give every current source a tested program and another program as its rollback target.
3. Remove the engine in several changes. Old captures, audits and publications must stay readable.

### Executable recipes returning an ingestion candidate

A stored program may return the same `FestivalCandidate` as an established
importer. Keep source extraction and evidence locations in the program.
Register the exact immutable revision and review the full source scope before
selection. The approval includes the fields and effects covered by the source
and the current-edition and ordinary-admission evidence needed to check the
program's output. An import never changes an edition status of `confirmed`.
Only an administrator can.

A reviewed direct source may additionally opt into `reviewRosterAdditions` under
`reviewOnly`. This scope requires an exact audit for publication, manual review
and artist notifications. Only a signed candidate event can confirm additions
with existing canonical identities. A source that asserts both billing groups
must still match current dates, status and existing roster order.

For an unranked partial announcement, use the same approval with
`verificationExecution: "perDocument"` and bind exactly `startDate`, `endDate`,
`lineup` and `status` to `entry` in `documentRoles`. The two dates must match the
edition. An additive announcement may omit previously confirmed artists or
repeat a headliner without changing their billing. Review can append only new
ordinary lineup members, in source order. A conflicting interval, ambiguous
identity or mixed change stays pending. A withheld verification uses the
existing diagnostic hold without claiming facts. The decision never updates
dates, status, ticket information or completeness.

For an undated partial announcement, combine `reviewOnly` and `reviewRosterAdditions`
with `completeCandidate`. Require exactly `lineup`, `status` and, if present,
`ticketsUrl`. Bind every field to the same entry or registered followed article.
The verifier must return the original `sourceCredits` in lineup order before
spelling corrections. A corrected label must be the exact name of one existing
artist. The original spelling may have no owner or only that same owner.
The host rechecks ownership at decision time and includes the ordered mapping
in the signed decision. A navigation change, conflicting owner or mixed diff
prevents approval. The normal review flags stay on the stored diff.
During repair both samples must still match the registered edition and
its catalogue interval, including null dates. The parser cannot propose dates.

These scopes preserve existing positions, record the observed clock and alert
the followers of the festival and of each new artist. Additions to a published line-up
[defer their playlists](#playlists-after-a-published-line-up).

A source whose other facts may publish on their own can set `reviewLineupChanges`
without `reviewOnly`. An observation that adds an artist then waits for review as
a whole. Any other verified observation publishes normally. This stored choice
replaces festival names in the publication policy. When the approved scope requires
both edition dates, a signed `pageRosterAdditions` decision can append the new
artists. The lineup and headliner fields may stay optional. The decision also
covers the first line-up of a `TBA` edition whose dates are already published. A
bill without ranks may repeat a known headliner, who keeps that billing. A
changed status, city or ticket fact does not block the decision and stays
unpublished until the next ordinary run. A `confirmed` status also stays after
that run. A removal, a billing change or a changed date still blocks it.

One direct HTML program may carry a separate `verification` source. The
source authority audit and selection bind its SHA-256. The same sandbox
executes each source independently on the exact documents. The verifier
returns the edition, complete typed date and billing claims, and visible
witness locations. The host checks the group against the whole candidate and
derives each field's provenance from the sealed document. A verifier may
withhold the entire candidate. Its output and the original parser result
share the existing bounded, expiring payload. Selection rejects a pair that
would exceed that payload. Later observations record the size failure and
follow the existing parser retry schedule. Prior recipes retain their
original representation and digests.

Protected repair normally replaces only the parser. A [stored parser repair
event](openclaw-lineup-review.md#stored-parser-repair) can also replace a
withheld verifier for a dated single entry. The server derives the new
pair authority from the unchanged source contract, not from caller input.
Selection binds both manifests, the event, the preparation and the exact
programs. Other verifier changes require administrator review.
A scope approved for manual review can stage an exact change for inspection.
A mixed roster and dates decision still requires a supported protected
approval before moving a source that relies on positive manual publication.

When the official registered entry has a stable same-origin endpoint, the
binding may name that exact direct fetch path. The source identity stays tied
to its original registered URL. The capture records the actual requested and
final URL. Transport still rejects any further redirect from the approved path.
With stored verification, approve the direct endpoint as part of the exact
binding and use `completeCandidate` with a single verifier invocation. The
sealed acquisition must match this path. Verified evidence identifies the
physical page while the source and candidate keep the registered identity.

For a source with a registered `fetchUrl`, set `registeredFetchUrl: true`
and `entryFetchPath` on the executable binding. The registered value must
equal the origin plus that exact path. Use `directEntry` authority and
assign each verified field to `entry`. A path alone remains the existing
direct-source option and cannot authorize a configured override.

For a source with a registered HTML follow rule, use `composedDocuments`
authority. Set `linkedHtml.children` to a single object with
`kind: "followLink"`, its role and the exact registered `followLinkPattern`.
The pattern accepts a literal, anchored path containing the edition year,
an optional decimal suffix expressed as `\d+` and an optional trailing
slash expressed as `/?`. The host interprets this limited syntax as data.
It requires the first eligible, visible and enabled same-origin anchor
in the captured entry and repeats discovery on replay. The child has its
own URL, timestamp and digest. Assign each field to the child role and
verify both ordered documents in one stored verifier call.

Both modes declare only the public entry in `documentPaths`, require a
reviewed verifier with `documentRoles` and preserve the original public
candidate URL. Field evidence uses the actual page that supplied the fact.
The exact transport is part of the authority digest. A changed setting
requires fresh review before new collection. Historical replay continues
to use the original sealed binding and captures. The modes cannot be
combined with each other, custom request headers or larger body limits.

Executable programs accept up to 10 MiB of UTF-8 per page and 50 MiB in total.
Ordinary input still has at most four documents. Page sequences retain their
own count and route checks below. A direct HTML entry can declare
`entryMaxBytes: 10485760`. Both older declarations (`1048576` and `2097152`)
retain their original scope and receive the same allowance without registration
or reselection. This also applies to the required HTML child described below.
Native retention of a declared entry still requires the protected archive-only scope.

For V3, `maxBytes` preserves the exact declaration from the immutable binding.
A descriptor can therefore have `maxBytes: 1048576` and `bytes: 1048577`.
The actual UTF-8 count and digest cover the entire body. Acquisition, execution,
verification, storage, replay and repair enforce the current limit for that
role and URL. Never rewrite a binding, receipt or historical descriptor to
substitute another declaration. The pair and capture hashes remain
stable. Declarative recipe limits are unchanged.

A composed source may authorize one exact same-origin module path and a unique
script locator in the entry HTML. The worker verifies the link before the second
GET and checks it again on sealed replay. Both complete documents must fit the
existing byte, deadline and origin limits. A missing link, redirect or wrong
media type fails the full collection and retains the normal retry policy.
A changed module path requires a reviewed binding revision.

JavaScript from the linked document is inert data. The verifier parses its
syntax with the pinned Acorn package and requires a unique static statement in
ordinary HTML host elements returned by the approved component. It ignores
inert, hidden and unsupported branches. The stored program owns extraction,
and a result without the required facts keeps its diagnostic for repair.
The verifier compares the exact dates, edition and locality, then
records the child’s real URL, timestamp and hash as field evidence. The source
still uses its original registered URL for selection, scheduling and rollback.

An executable binding can describe two ordered same-origin HTML roles
under the existing V3 capture format. One role requires a link to a pinned
path. The other chooses the first eligible link in a uniquely witnessed
visible editorial section, from edition-year path prefixes stored in the
binding. The sealed parent establishes each role's exact route or its absence.
Once a route is established, that child is required. A failed child discards
the collection and retains the shared origin backoff. Replay derives the same
roles and routes from the sealed parent before accepting any child.

All three documents share the existing acquisition deadline and origin budget
and retain the ordinary per-document byte and aggregate slot limits. The
parser receives only captured documents, keyed by their roles. For native
selection, review the exact binding, program and independent verifier with
`composedDocuments` authority. Set `storedVerification.completeCandidate.optionalHtml`
to true and map each allowed field to its role. The verifier repeats the ordered
`optionalHtml` outcomes, each with a role and either `absent` or `approved`
with its exact URL. An absent role supplies no facts. A captured ticket page
with no admission claim or warning requires explicit `ordinaryAdmission: false`.
A navigation link cannot establish availability. A different same-origin
destination requires a visible, enabled link on the captured ticket page.
When the optional page changes ticket navigation without proving admission,
keep the complete observation for signed review. Do not write a new link,
send an availability notification or discard the attempt as a failed publication.

For one optional role use a single `pinnedLink` or `selectedLink` child.
A pinned link can explicitly accept the anchor without its trailing slash
using `acceptSlashlessLink: true`. The request still uses the exact pinned
path. For a localized home page, set `entryFetchPath` and declare only the
registered entry in `documentPaths`. The linked path remains pinned.
A selected link also declares only the entry. Its reviewed `discovery`
program runs in the existing sandbox against the entry and returns a single
`path` or an explicit null. The host checks a visible, enabled anchor under
the bound `pathPrefix` and repeats discovery on replay. A broken chooser,
missing required scope or rejected link fails collection. Repair records
the exact role outcomes separately for the healthy and failed captures.

Use `pageSequence` for an ordered set of public documents. The entry is
the only `documentPaths` item. A reviewed same-origin `entryFetchPath`
can supply the physical entry. The parser sees the logical entry URL.
The sealed receipt, field evidence and replay preserve the actual direct
address. Neither entry address can be requested again as a child.
Register `maxPages`, the sandboxed `discovery`
program and up to 16 reviewed routes. The program returns a `next` array
of requests, each naming a zero-based `parent` from the existing captures.
An empty array ends discovery. A fixed `path` and `format` authorize a
same-origin document from the entry. A `prefix` and simple `selector` require
a matching visible, enabled link on the exact parent. With `format: "text"`
the selector must instead find the single active module script of that parent,
and its `.js` or `.mjs` address must match the prefix. Use this for a page
whose build renames its script. The programs receive the script as text and
the host never evaluates it. The source may keep its stored follow pattern;
the reviewed source scope pins it. For a public query
or an external public document, pin the complete HTTPS `url` and `format`
and request that exact URL from parent zero. Review every destination
with the immutable binding. Never supply private or transient URLs.
Each origin has its own existing budget. All pages share one deadline.
Only an exact same-origin HTML index can serve as a parent when it has a query.
A fixed `.js` product route declared as JSON may return a JavaScript media
type. The host requires valid JSON object or array data during collection and
replay. It never evaluates the response as code.

A sequence may pin one previously reviewed PNG logo. Set the exact public
HTTPS `url` ending in `.png` without a query, `format: "json"` and
`logo: { parentPath, selector, sha256, contentType: "image/png" }`.
Discovery must request it from the captured same-origin parent at that path.
The selector must find exactly one visible, enabled image with that exact
`src`. When the parent appears, its logo must follow. The host checks the
PNG signature and SHA-256 while streaming at most 256,000 bytes. It stores
the actual media type, byte count and hash in the receipt. The only guest
document is the JSON projection `{url, sha256}`. Replay checks this exact
projection and its parent. A changed asset needs fresh review. The host
does not retain image bytes, decode pixels or infer billing.

Within one collection, sibling links can reuse the parsed parent only while
its URL and exact body match. Each target still needs its own route and
visibility checks. Transport and replay have separate parsers.

The maximum is eight request groups and 96 documents including the entry.
Each page is at most 10 MiB and all pages together at most 50 MiB, including
the larger of the original logo size and its stored projection for each logo.
The host rejects repeats, incomplete responses, redirects, absent pages,
changed order and unapproved destinations. It repeats discovery from sealed
bytes during replay. The V3 manifest retains each page identity, receipt,
byte count and digest. Up to three storage slots hold the ordered body bytes
and slot three holds the result. The sealed sum of stored document lengths
selects 512 KiB chunks through 1.5 MiB and 1 MiB chunks above that through
3 MiB. Larger sequences use 17,476,267 bytes per slot (50 MiB divided by
three, rounded up). Only the last chunk can be short. Check the exact layout,
reassemble the bytes before decoding UTF-8 and verify every document hash.
This preserves both earlier layouts without changing a manifest or its seal.

Discovery, extraction and independent verification each have 5,000 ms of guest
CPU per invocation, including replay. Each worker has at most 30 s of wall
time. Per-document verification shares one 30 s deadline across all roles.
Existing `programCpuMs: 1500` declarations remain part of the registered pair
and its digest. They do not grant extra CPU. No binding change or reselection
is needed. Each isolated process has a 256 MiB V8 old-space limit and a separate
256 MiB QuickJS allocation limit. The stack stays at 512 KiB, source at 512 KiB
and output at 128 KiB. IPC carries validated strings separately from the guest
metadata so JSON escaping cannot multiply the entire input inside the VM.
An oversized or incomplete capture stays on hold. Never drop pages to fit.

For a reproducible offline memory check, use the pinned Node version on Linux
with installed dependencies and a fresh dedicated cgroup for each run.
Run `node --import tsx scripts/benchmark-stored-program-budgets.mjs --smoke`
for 20 KiB, then use `--full` on a load host for five 10 MiB pages. This uses
mock transport and storage, real discovery, packing, readback, guest execution,
independent verification and two repair samples with heavily escaped text.
The full case also rejects one byte over the aggregate. Record the commit,
Node version, cgroup limits, elapsed time, slot sizes, host peak RSS and sampled
parent plus child RSS (KiB). Repeat the full run three times sequentially.
Sampling every 25 ms can miss short peaks or count shared pages twice. Check
`memory.peak` and `memory.events` for the whole cgroup, including OOM kills.
Neither heap limit bounds RSS. Before rollout measure concurrent workers,
the real relay and PostgreSQL 17 separately on disposable infrastructure,
including transaction duration, peak memory, retained bytes and WAL.

For a single complete candidate with a registered physical entry, the
planner checks the replayed document URL, hash, observation time, edition
and field evidence before attributing the fetch to its logical source.
Changing origin is a separate [`moveSource`](#administrator-recipe-api) operation.
Check the current case, approved host, schedule and lease first. Hold a
destination outside the existing authority for explicit source review.
Do not grant automatic redirects or replace the logical catalogue URL.

For both direct and multi-page complete candidates, omit unproven stock.
An explicit `unknown` cannot overwrite the last known status. A stock claim
on these pages needs independent `ordinaryAdmission: true` evidence.

For a sequence use the reviewed `composedDocuments` scope and set
`storedVerification.completeCandidate.pageSequence` to true. For each
field map `documentRoles` to `entry`, a specific `page-N`, any child
(`pages`), or both the entry and at least one child (`entry-and-pages`).
The independent verifier identifies each actual document in order. Check
the registered pair using `shadow-program` with that scope before selection.
Install the matching [repair client](openclaw-lineup-review.md) first.
A repair preserves the discovery program, routes and independent verifier
and checks both healthy and failed document sets before changing the parser.

For a chained capture, use `linkedHtmlChain`. Its first role is a pinned
HTML link from the registered entry. The second role supplies a reviewed
discovery program, path prefix and anchor selector for the intermediate page.
The discovery program receives only that intermediate capture and the edition year in
the existing sandbox. It returns one root-relative path or withholds it.
The transport follows only a visible, enabled link in the preceding
capture to an exact path on the bound origin. A failed step discards the
collection under the existing deadline, per-document limits and backoff.
Protected preview, selection preflight and retained evidence reads reproduce
discovery from the exact captures before accepting the three ordered roles.
The stored verifier can check a partial lineup announcement and ordinary
admission separately. It runs once per role with a single shared wall limit.
The entry witnesses the ticket fields, the terminal article witnesses the
lineup and its partial status, and the navigation page witnesses only its
link. Every verified field carries the URL, observation time and digest of its
own document. The independently witnessed article dates must match the pinned
catalogue interval. They establish the edition and never become writable fields.
Older captures that lack this interval stay readable in dormant preview.

The composed source authority covers lineup, partial status and ordinary
admission, with publication, manual review and notifications. Only an
admission-only change with current entry evidence can use automatic publication.
A lineup-only change needs a signed roster decision. By default, every artist
must have one existing canonical owner. The decision appends artists in
announcement order and leaves both existing billing groups intact.
Mixed, stale or uncertain observations stay held. A roster decision queues
playlists only for a [first line-up](#playlists-after-a-published-line-up). Selection requires an
exact ordered three-document capture, the registered program and role verifier,
and a current source authority audit. The same proof is required for a reviewed
rollback to a previous version. Install and verify the corresponding OpenClaw
repair transport before selecting a source with this binding.

For a chained partial announcement only, the reviewed source may additionally
enable `reviewArtistCreation: true` in `storedVerification`. Record the
`artistCreation` effect alongside all three existing effects for the exact
verifier digest. The entry report must then supply `artistRoster` with
`interval`, `visible` and `performers`. The two independent lists come from
the visible edition roster and the same edition's structured performer data.
Each holds at most 150 names. Every announced credit must occur exactly once
in both, with the same spelling. The interval must match the article and edition.

Only zero-owner names without slug or orthographic collisions may be proposed.
The [signed decision](openclaw-lineup-review.md#reviewed-stored-roster-additions)
binds both captures and the ordered proposals. After approval, the transaction
creates unresolved artists, checks the plan again and records the name-to-ID
mapping with publication and its audit. A changed plan aborts all writes.
Existing artist identities, provider bindings and playlists stay untouched.

A binding may instead name one required HTML child using
`linkedHtml.children: [{ kind: "requiredDocument", role, targetPath }]`.
The immutable binding names the exact same-origin target. Entry markup does
not supply the child URL. Both HTML responses are required and share one
acquisition deadline and the existing origin budget. A failure at either
step discards the collection. Each gets the global 10 MiB page allowance.
A `maxBytes` declaration of `1048576`, `2097152` or `10485760` remains bound
to the approved child only. The sealed V3 manifest records
the child's role, exact URL, response metadata, observation time, original
declaration, byte count and digest. Administrator preview accepts the larger
child after the entry. Selection checks the admission role for both ticket
fields even when the document would fit the ordinary budget.

Native selection for this exact two-document binding requires a separately
reviewed stored verifier and source authority for the composed documents.
The approval binds the executable pair, verifier digest and field-to-role
map. The stored parser and verifier receive the same sealed documents. The
verifier checks each fact in its approved role. The application checks that
the facts match the original candidate and attests each field with that
document's exact URL, observation time and digest. The catalogue writer
applies its normal edition, identity and publication rules.

For a complete candidate, bind every allowed field in `storedVerification.documentRoles`.
Use `entry` for direct fields, the followed article for a registered follow
rule, or the required admission role for the ticket fields described below.
Set `completeCandidate.requiredFields`
to a nonempty subset of that scope. The verifier runs independently over the
same input and repeats the required subset, warnings and billing flags. It
confirms each evidence item in order, including repeated claims, with the
same field, value and approved role. The host derives the URL, time and hash
from the sealed document. A missing required fact or conflicting claim
blocks the result. Optional fields stay absent. A separately verified
`editionInterval` can establish the edition for a repair without proposing
dates. It must agree with any extracted dates and the repair baselines.

For a required HTML pair, approve `composedDocuments` and `ordinaryAdmission`
along with the actual entry fields and effects. Bind both `ticketStatus`
and `ticketsUrl` to the required child and every other field to `entry`.
The verifier runs once on both pages. It reports both document references
in order and sets `ordinaryAdmission: true` only for unambiguous ordinary
admission in the exact edition. Both ticket claims must come from the child.
The supported states are `available`, `low`, `sold_out`, `not_on_sale` and
[`day_tickets_only`](ticket-states.md#sold-out-festival-pass).
The parser's `ticketSupplement` binds `sourceUrl` to the entry, `ticketUrl`
to the child and `editionYear` to the approved year. The public `ticketsUrl`
can be a different same-origin HTTPS destination confirmed by the verifier.
Publication rechecks both sealed documents and the retained result. The
stock evidence keeps the child's own observation time and digest.

Selection requires a clean control. When admission is missing, conflicting
or limited to add-ons, withhold the result or report a warning without
stock, supplement or admission confirmation. If the source separately
proves a link to the child on the homepage, an explicit
`completeCandidate.navigationFromEntry: true` permits retaining that one
navigation fact with role `entry` and a warning. It cannot authorize a sale
or a publication. Keep the ticket fields optional in `requiredFields` if
the source can report other facts while admission remains unresolved.

For a fixed HTML or JSON stock endpoint, including another origin, the
reviewed pair may instead bind `ticketSupplement` with `role`, `url`,
`format` and `purchaseUrl`. The latter pins the public checkout destination
independently of the evidence URL. Only a fixed numeric query is supported.
Keep `documentPaths` to the logical entry. An optional `primary` declaration
inside the supplement specifies `role` and a same-origin `targetPath` for
an additional **required** HTML page, such as a separate artist list.
The verifier must map each primary fact to its actual page. Pin an alternate
physical entry using `entryFetchPath` when needed. The document order is
entry, additional primary if configured, then stock. Individual documents
retain the 10 MiB cap and require explicit matching media types. A fixed
`.js` supplement declared as JSON accepts the same JavaScript media types
as a sequence product feed. Collection and replay require a JSON object or
array and never evaluate the response. The
stock verifier can also confirm an explicit `unavailable` state.

An audited `composedDocuments` scope with `ordinaryAdmission` must match
the immutable pair. The native worker charges each GET to the requested
origin under one deadline. No response can choose the next address. The
worker never follows redirects, supplies request credentials or posts data.
Failure of any required request discards the collection. The stored
program and verifier see exactly the approved inputs. Replay and publication
check the retained URLs, hashes, formats, clocks and stock claim again.
Repair may replace only the parser within the unchanged binding.

### Public inventory as the last page

For official sellers requiring multiple reads, `pageSequence` can pin one
inventory route. Its `url` must be the exact provider document identity,
its format is `json` and `inventory` contains the typed provider `source`
and public `purchaseUrl`. The latter is evidence only. Select the route as
the only member of the last group from parent zero. The normal GET
transport cannot fetch the inventory projection.

The installed public readers support Paylogic sale and storefront,
eBilet event and limits, and Weezevent initial widget rendering. Only
the existing read operations are available. The program cannot set
methods, headers, bodies or targets. Each read charges its own origin,
respects the common deadline and shared pauses, and must complete once
in order. A failure discards the whole collection.

The final document has type `application/vnd.loudweekend.inventory+json`.
The sealed JSON contains the provider, version, reduced public data and
ordered successful method and endpoint digests. Session material, raw
responses and request bodies stay out of captures and guest inputs.
Selection requires complete ordinary admission evidence. The verifier
must agree on the edition interval, identify both dates on the entry,
and bind both ticket claims to the inventory document. For a corroborated
link, `entry-and-pages` requires the same URL on both the entry and the
inventory document. A product scope
where applicable must match the reviewed provider coordinates. The
writer replays the ordered pages and checks persisted evidence against
the resulting edition before commit. No automatic playlist refresh is
authorized by an inventory observation.

An immutable executable recipe can opt into `verificationExecution: "perDocument"`.
The original parser receives the complete sealed input. The same stored verifier
runs once per sealed HTML role through the existing engine. The verifier calls
share one wall-clock allowance and keep the standard per-call CPU limit. An
approved direct entry can use this mode with an entry-only field-to-role map.
For a required pair, both reports must independently identify the same edition
and interval before the child can confirm any facts. The application assembles
the reports into the existing aggregate result and applies the same publication
and warning gates. The recipe pair digest binds the execution mode. Code-only
repair preserves the mode and verifier, and previous recipes retain whole-input
verification.

Both inputs and the verified result are retained under the existing capture
quota. If ordinary admission cannot be verified but the other reviewed
fields still match, a warning stages a protected hold for Clawdbie and keeps
the regular cadence. A held observation cannot replace the last verified
control for a later repair. An acquisition failure still follows the
existing backoff.

The worker seals the original candidate with its collected inputs. It checks
the candidate's source, observation time, edition and field coverage, then
reads the claimed witnesses from the approved capture.
Absent stock produces no stock change. Conflicting evidence and established
date or roster changes that require review cannot publish automatically.
A new act without a usable slug, with a [near match](../README.md#names-that-nearly-match)
or with a cancelled entry in this edition also holds the candidate for review.

`lib/catalog/artist-slug.ts` forms the slug of a new artist for automatic and
reviewed publication. Accented and Nordic letters become plain ones, so `MØL`
gets `mol`. A name without a Latin letter or digit gets `artist-` and a short
code that depends only on the name. A name without a letter or digit in any
script has no usable slug. An existing artist keeps its stored slug, for example
`m-l`, and also owns the slugs that its name and aliases would get now. A
respelled name is therefore held even when the stored slug is older than this rule.

A candidate names at most 500 headliners and 500 other acts. The signed roster
decision and its receipt accept the same number of additions in each group.
The bound leaves room above the official Hellfest line-up page, which linked
307 act pages on 2026-12-24. The 128 KiB program output, the 96 KiB decision
response and the 150 new artists per decision remain separate limits. A review
client from an earlier release may stop at 300 additions in one group;
[update its files](openclaw-lineup-review.md#openclaw-host) before a larger decision.

A successful native candidate with a diagnostic warning and no extracted
facts is staged for a protected hold. Completion records a successful check
and keeps the normal interval. Clawdbie can inspect and hold the exact sealed
candidate without publishing. Identical diagnosed warnings within the same
source, edition and active revision reuse one episode. A verified observation
or a changed warning starts a new episode on the next diagnostic.

An approved `completeCandidate` with facts and unresolved review reasons
also supports a protected hold, including a proposed diff or multiple policy
reasons without parser warnings. Eligible date corrections, roster additions
and admission holds keep their decisions. The worker seals the exact observation and
separately fingerprints the ordered source facts, effective candidate,
changes and reasons. A repeated fetch in the same episode stays quiet
after a hold. Changed facts or reasons require a new decision.
The signed hold leaves the candidate pending and grants no publication
or provider authority. Repair skips these acknowledged unresolved captures.

A withheld diagnostic is never the healthy control for repairing a later
parser failure. Repair skips only diagnostics backed by the sealed outcome
and exact worker acknowledgement. It checks the prior verified capture against
that attempt's own acknowledgement and the current edition. A warning paired
with verified unchanged facts outside this hold remains eligible as a repair control.

A source may approve separate witnesses for its visible edition dates and
ticket navigation. Structured city and ordered performers require an exact
current Event identity corroborated by the visible dates. A performer label shaped
like a date, clock time, stage or countdown withholds the whole observation, here and
in an approved separate lineup region. Such words inside a band name do not, and
neither does one bare weekday or day label such as "October 31". Several of them count as day headings.
A complete date with its weekday behind a name is removed. A range of days is withheld, and so is a date after
a word such as "from" or "el". Weekdays and months are known in English, German, French and Spanish. A city-authorized
program pins the shared catalogue city in its comparison context. A city
change requires protected review because it affects other editions.
An image-only announcement keeps the original review warning. The source
coverage may specify `ticketsUrl` independently of `ordinaryAdmission`.
The navigation link alone cannot establish ordinary admission stock.

For visible locality evidence, the reviewed source pins an exact edition title
and two independent visible locations for the complete date and city statement.
Both statements must agree in the same captured entry and any canonical or
Open Graph URL must match the registered source. The program uses a V5
catalogue baseline and carries dates and city only. A shared city change stays
outside date-correction approval, and marketplace content carries no ordinary
admission authority.

A full-roster source may instead bind the exact page title to both stored
edition dates. Its approved title format and official artist-card scope travel
with the selection. The host checks the title against the selection or attempt
catalogue baseline and verifies every ordered artist credit and official
artist link in the same capture. The candidate contains lineup only. The title
cannot propose different dates, and a missing artist in a complete verified
bill stays subject to the existing removal review.

The existing ingestion comparison and writer handle identity, ordered lineup
additions, catalogue changes and publication effects. The normal worker
transaction owns the attempt, candidate and source acknowledgement. Replaying
an unchanged candidate records the attempt without a new publication. A failed
verification retains the source backoff and the existing scoped program repair
event.

### Recipe templates

Some organizers use the same page markup for several festivals. A template keeps one parser and one verifier
for such a pattern, so another source needs only its parameters. An administrator creates a template through the
[recipe API](#administrator-recipe-api). Templates live in the database and are never seeded from the repository.

A `definition` has these parts:

- `engine` is `quickjs-wasm-v1`. `source` is the parser and `verification` the separate verifier.
  `verificationExecution` is optional, as in an ordinary recipe.
- `parameters` is a list of up to ten entries. Each has a `name` of letters and digits, a `type`, a short
  `description` and an optional `default`. A `path` is a path on the registered site, a `label` is a short
  visible text and `labels` has up to 20 of them.
- `requiredPage` is optional and adds one page of the same site to the registered one. It has a `role`, the name of
  a `path` parameter in `path` and an optional `maxBytes`.

The expansion puts one constant in front of both programs and does not change their code:

```js
const TEMPLATE = {"origin":"https://sample-fest.example.org","festivalSlug":"sample-fest",
  "parameters":{"heading":"Line-Up","actPath":"/line-up/act/"}};
```

The address, the edition year and the festival come from the registered source. The programs get `editionYear` as
usual. A parameter is refused if it contains a URL or a host name such as `shop.example.org`. A text without a space
after a full stop, such as `1.Tag`, looks like a host name too. A four-digit year or a date such as `8 July`,
`8 de julio` or `08.07.` is also refused, because the page has to prove the edition.

The result is an ordinary, self-contained draft. The importer never reads a template. Review of the source scope,
selection and rollback stay separate steps, and the recovery fingerprints of recipes need no scope for templates.
The audit entry of the draft keeps the template ID, its revision and digest and all parameters. A new template
revision changes no draft and no selection: register another draft from it and select that draft. A source with
a fetch override, a follow rule or request headers needs an ordinary draft.

### Recover one source without replaying external effects

For [#890](https://github.com/KirDE/loud-weekend/issues/890), record the exact
source, edition, selection generation, attempt and affected candidate or
publication before taking action. Keep unrelated source and provider work out
of the recovery.

- **Future runs:** use the protected selection action and its expected
  generation. Return to a validated prior recipe revision. There is no other parser to
  return to: a source without a selected recipe is not checked at all.
- **Unpublished work:** an old attempt or decision must not be resumed under
  the new selection. Keep the historical candidate and audit. Use protected
  rejection when the candidate is still eligible. After the selection advances,
  use the administrator's exact `supersede` action for the stale unpublished
  candidate, then restage against the current context as needed.
- **Committed publication:** do not edit or delete the original publication.
  Reconcile the exact approval receipt after a lost response. If facts were
  wrong, stage new edition-scoped evidence, compare the current catalogue and
  separately approve the smallest correction. A historical replay with
  expired, missing or unsupported inputs is unavailable, not a pass.
- **Pending outbox:** keep the original dedupe key and publication link; let
  the existing transactional ingestion outbox drain recover it. Its receipt
  means the notification intent was recorded, not that an email was sent.
- **Sent or uncertain effects:** selection rollback does not recall a
  notification or reverse a provider write. Read existing delivery receipts or
  [provider checkpoints](playlist-provider-checkpoints.md) for the original
  identity and operation. If verified, retain the receipt and do not resend;
  if uncertain, leave it unresolved and use that subsystem's reconciliation
  path, not a new job, changed target or blind retry. A needed external
  correction is a separate authorized operation.

#### Recovery rehearsal evidence

These exercises use a disposable database. See the [recipe draft integration
suite](../tests/importer-recipe-drafts.e2e.test.ts) for the selection and review
cases; the fixtures do not establish recovery for a production source.

| Exercise | Isolated evidence |
| --- | --- |
| Roll back with a worker still running | Generation and lease fences block the old worker; it cannot complete newer work or clear a replacement lease. |
| Keep old candidates auditable | Stale generations cannot stage or apply old evidence. Explicit supersession retains the old candidate and one receipt, including after capture cleanup. |
| Reject a changed baseline | Approval checks the current catalogue; a changed baseline blocks the stale candidate. |
| Reconcile a lost acknowledgement | Repeating the exact intent after a commit returns the original receipt without another publication. |
| Recover pending and uncertain effects | Rollback preserves the pending outbox link and key. A failed drain retries that same entry, and an existing sent receipt remains unchanged. The [simulated provider test](../tests/youtube-playlist-publication.e2e.test.ts) separately reconciles lost create and insert responses from the original checkpoints. |
| Correct a committed error | A separate reviewed correction retains the original publication and independent newer data; a retry returns its original receipt. |
| Preserve scheduling | Switching away and back keeps cadence, next run, and failure/backoff history. |

For recipe-to-recipe recovery, pin the previous validated binding and recipe
revision with fresh replay proof and the expected selection generation. The
suite rehearses revision 2 → revision 1.
Receipts of the retired importer stay readable, but its runs cannot be replayed.
Don't run an unrelated recipe against those bytes and count it as equivalent.

A local rehearsal does not substitute for a check of the source's own rollback target and receipts.

### Direct organizer interval proof

A version-1, organizer-only recipe can opt in to an `organizerInterval` reader
on its single required direct HTML entry. The entry and the document's unique
canonical URL must match the registered source. The date selector reads one
visible English date list such as `1-2-3-4 July 2027`. The recipe declares the
expected number of consecutive days. The calendar validates every day, and
the list's observed year must agree with the step's edition observation.
Both readers operate in the same scope as the organizer name.

The `nameDefinition` specifies the terms heading, the marked definition
container, the preceding section heading, and the paragraph's literal prefix
and dash separator. The organizer selector may match other paragraphs.
The terms must contain just one visible paragraph with the role label across
the whole main section, regardless of capitalization. That paragraph must
match the configured selector and heading scope. The separator distinguishes
the name from the rest of the definition.
The [direct terms fixture](../tests/support/recipe-organizer.ts) shows the
shape using synthetic organization names.

The immutable recipe pins the selectors. Replay derives both ISO endpoints
and their selector from the same sealed document as the organizer name.
Staging and approval compare both dates with the claim-time edition interval.
A same-year date mismatch blocks staging and leaves canonical facts untouched.
Approval retains the normalized role clause from the verified paragraph with
its locator, observed interval and document hash. The audit keeps this bounded
excerpt after capture cleanup, including for no-op approvals. If the approval
changes the organizer, its publication keeps the same evidence.
The approved candidate read checks that the retained evidence agrees with the
sealed manifest, draft and claim-time edition interval before returning it.
Recipe hashes, previews and approval intents retain their existing formats.
Earlier receipts remain readable and contain an excerpt only if it was
recorded when the decision was made.

### Administrator recipe API

Use `POST /api/admin/importer-recipes` with a current administrator session,
the trusted application `Origin` header and a JSON object with an `operation`
field. Editors and ingestion-agent credentials do not grant access. Replies
are not cacheable. When a request is refused with 409 or 422, `detail` names
the reason if the service knows it. The usual request envelope is 5 MiB of
UTF-8 JSON.
Validation, registration, preview, selection, selection receipts and repair
application allow up to 301 MiB to accommodate escaped input. Decoded byte
limits, document counts and binding checks still apply independently.
For large comparisons, use two separate previews rather than exceeding the
wire limit. Submit only public-source captures, not credentials or private data.

- `validate` accepts `binding` and `recipe` without saving. `register` also
  requires `sourceId` and `editionId` and appends the validated pair. Both
  take an optional positive integer `draftRevision`; it is required when
  the component revisions differ. Without it, the shared component revision
  remains the draft revision, preserving older clients and stored drafts.
  The returned `revision` is the draft revision used in all later commands.
- `registerTemplate` takes `templateId`, `revision`, `definition` and a short `reason` and stores one immutable
  revision of a [template](#recipe-templates). The same content again returns the stored revision, and other
  content returns 409. `inspectTemplate` takes `templateId` and `revision` and returns the definition with every
  draft that was registered from it. Copies of these drafts for the next edition and repaired drafts are not listed.
- `expandTemplate` takes `sourceId`, `editionId`, `draftRevision` and
  `template: { templateId, revision, parameters }`. It stores nothing and returns the complete `binding` and
  `recipe` with the digests for the review of the source scope. `register` accepts the same `template` instead of
  `binding` and `recipe` and then requires `draftRevision`.
- `preview` takes `sourceId`, `revision` and `captures`. A stored page sequence
  can preview its full ordered set under the same discovery and byte limits
  as selection. Other bindings keep their existing limits. `compare` takes
  `sourceId`, `revisions: { before, after }` and `input`:
  `{ mode: "shared", captures }`, `{ mode: "per-revision", before, after }` or,
  for executable revisions, `{ mode: "retained", captureId }`.
  Each capture has `url`, `format` (`html` or `json`, for programs also `text`),
  UTC millisecond `observedAt` and `body`. The output contains extracted
  evidence, not the original body. Both commands are offline and store nothing.
- `compare` needs two declarative or two executable revisions. For executable
  ones it runs both stored pairs one after the other. `before` and `after` name
  the program digests, the outcome or failure code of the parser and of the
  verifier, and the `candidate` facts and warnings without excerpts.
  `difference` shows a changed parser or verifier, changed top-level binding
  keys, the state of each candidate field, added and removed acts, an order-only
  change and changed warnings. Spelling variants of one act are not a change.
  `candidate` and `difference.facts` are null when a program failed or returned
  no valid candidate. Equal facts with different `outputSha256` values differ in
  their evidence or in a field that the comparison does not list.
- A `retained` comparison reads an unexpired worker capture of the same source.
  Take its ID from the `candidate` answer or from the failure audit entry. Both
  bindings must read exactly its documents. The answer names the capture and its
  manifest digest. `decision` says what ingestion would do with each result in
  the current catalogue under the scope of the selected recipe: `unchanged`,
  `publishable`, `review` or `blocked` with a reason such as `unsupportedScope`.
  A revision that is not selected gets the scope of a prepared revision, so its
  added acts can wait for a review. The answer does not authorize a selection.
- `shadow` takes only `sourceId` and an exact registered draft `revision`.
  It needs no activation and returns ephemeral observations and diagnostics,
  not response bodies, an attempt, a candidate or publication authority. It
  checks current source/edition applicability in a read-only snapshot before
  using the same bounded native GET and PostgreSQL origin limiter as the
  worker. Only that limiter can change: a remote rate-limit response pauses
  the origin for the worker too. Shadow does not change source cadence,
  retry counters, freshness, selection, queues, captures or catalogue state.
- The [local operator](production-deployment.md) command `shadow-program`
  acquires registered executable documents for private comparison on identical
  bytes. It checks the current administrator, exact registration, immutable pair,
  active selection and current official host before and after the acquisition.
  A registered entry on an immediate subdomain of that host requires a
  matching current authority audit for the exact source URL and verified pair.
  Without a scope it accepts one direct HTML entry up to 10 MiB. Linked
  documents and alternate fetch routes require the current matching reviewed
  candidate scope and verifier. Redirects, active source leases and pending
  failure backoff are excluded. It uses the worker transport and shared origin budget.
  Only operator audits and that budget can change. HTTP `shadow` stays
  declarative and never serves the private page or executable result.
- The admin console's festival refresh (`POST /api/admin/refresh/[slug]`)
  checks the exact current edition. It runs only sources with a selected recipe and
  answers 409 if the edition has none. Each source uses its pinned recipe
  revision and generation, sealed captures and shared transport budget. A
  successful check preserves the original schedule, even when the ordinary
  worker is already due or the initial slot is unset. Busy, backed-off,
  deprecated or pending-review recipe sources are skipped. A manual check
  cannot publish or start automated review or repair. A warning with no proposed changes keeps its sealed acknowledgement
  for later scheduled repair. A withheld diagnostic still requires an earlier
  verified control. A pending manual change cannot serve as that control.
  The queued count includes one item per staged recipe candidate.
  Read its `candidateId` from the parser run log. Use the protected `candidate`
  operation to inspect the pending capture and its manifest digest. Inspection
  retains the same manual review requirement as the stored change. Apply only
  a supported, separately authorized decision, or use `reject` with that exact
  candidate, capture, digest and reason. Ordinary scheduled ingestion can
  collect fresh evidence and apply its usual policy on the next due attempt.
- `scheduleFirstCheck` moves the next cadence slot to now, once for each
  selection and only before a worker claims that generation. Supply the
  exact `sourceId`, `editionId`, `revision`, `generation` and a short `reason`.
  The selection must be an executable program. A lease, manual pause or retry
  deadline blocks scheduling. A failure recorded before the first claim
  belongs to the replaced recipe, so it does not block, and its count stays
  until a run succeeds. A registered source that never ran is eligible too, so its first
  check need not wait a full cadence. The run keeps the shared origin budget. Only the normal
  due worker can collect and process the observation. The same administrator can repeat the request
  for the active selection to recover its `auditId`, `originalNextRunAt` and
  `scheduledAt`. Changing selection before claim restores the original time
  if the slot is still unchanged. The receipt alone proves only scheduling.
- `recheckSource` moves the next cadence slot of a healthy source to now, for example
  after a new artist alias or a confirmed separate act. Supply `sourceId` and a short
  `reason`. The selected program stays, and the ordinary due worker makes the check. A
  lease, a pause, a failed last check or a check in the last ten minutes answers 409.
- `moveSource` follows an official page of a current or
  [still hidden](festival-onboarding.md) edition to a new address. Supply `sourceId`,
  `editionId`, the registered `expectedUrl`, the new `url` and a short
  `reason`. A binding names the registered address, so select `target: null`
  first, move the source, then register and select a revision for the new
  address. A live lease, fetch override or deprecated source blocks the move.
  The move clears the review pin or expired lease that the deselected recipe
  left, and its audit entry keeps their IDs. The schedule, retry deadline and
  failure history do not change.
  A page sequence finds its own pages, so its source must not keep a stored
  follow pattern: add `clearFollowLink: true`, with the same address if only
  the pattern has to go. The audit entry keeps the previous pattern.
  Check that the new page belongs to the same organizer before you move it.
- `retireSource` switches off a replaced or unused source. Supply `sourceId`, `editionId`, the
  registered `expectedUrl` and a short `reason`. Select `target: null` first. A live lease blocks the
  operation; an old review pin, failures or a deprecated source do not. The source leaves the health
  counts, the review queue, the console diagnostics and the public checks of its edition. Its attempts,
  candidates and publications stay. Nothing checks a current edition after its last enabled source, so
  that request needs `confirmLastSource: true`. The audit entry keeps the reason, the previous address
  and pin IDs, and whether it was the last source.
- `enableSource` switches a disabled source of a current or still hidden edition on again. Supply `sourceId`,
  `editionId`, the registered `expectedUrl`, a `refreshPolicy` and a short `reason`. A selected recipe or a live lease
  blocks the operation. It clears the old failures, review pin and expired lease, and the audit entry keeps
  the previous values. The source then behaves like a registered one: it stays unclaimed until a recipe is
  selected and first becomes due one regular cadence later. The operation fetches and publishes nothing.
  Repeating the request returns the stored source and its audit entry.
- `registerSource` adds an official page to a current edition. Supply `festivalSlug`,
  `editionId`, the HTTPS `url`, a `refreshPolicy` and a short `reason`. The source stays
  unclaimed until a recipe is selected and first becomes due one regular cadence later,
  or earlier after `scheduleFirstCheck`.
  It fetches and publishes nothing. Repeating the request returns the stored source and
  its audit entry. Other settings at the same address return 409, and so does a disabled source: use
  `enableSource` for it.
  Check first that the page belongs to the organizer of this edition.
- `recordMaintenance` adds the start of maintenance work, a needed code release or its end to the audit for the
  [source metrics](source-metrics.md#maintenance). It changes neither the source nor its schedule.
- `onboardFestival` takes a festival that the catalogue does not have from its official address to a
  selected recipe. It runs the steps above in one resumable call. See
  [Bring a new festival online](festival-onboarding.md).
- `observeEarly` takes `requestId` (a UUID v4), `sourceId`, `editionId`,
  selected `revision`, `generation` and a short `reason`. It can make one
  real early attempt for a healthy direct organizer interval or a reviewed
  archive-only executable recipe with a future cadence slot. It uses the
  native worker and sealed review flow.
  A successful early observation keeps the existing next-run time and
  stages a candidate with its normal import event when review is needed.
  A quiet archive observation returns an unchanged receipt. Archive-only
  authority permits no publication. Other review or publication decisions
  require their own authorization. After a failure, shared origin
  deferral or storage quota refusal, the ordinary worker retries at the
  native deadline.
  Repeat the exact request with the same administrator after an uncertain
  response. The durable receipt returns the original attempt, its current
  status and any completed candidate or retry time. An interrupted attempt
  is never reissued by replaying the old request. A completed early attempt
  is distinct from an observation made by the ordinary cadence.
- `selection` takes `sourceId` and returns the edition ID, selected revision
  (or null) and generation. After reviewing the diff, `select`
  takes `sourceId`, `expectedGeneration`, `reason` and
  `target: { revision, captures }` to select an exact revision, including a
  previous revision for rollback. `target: null` stops the checks of the source,
  because the importer claims only selected recipes. Use it before `moveSource` or `retireSource`.
  A stale generation returns 409. On an uncertain response, first call
  `selectionReceipt` with the same fields instead of resubmitting the write.
- To expand a verified page roster to a separately approved full festival
  recipe for the same source and edition, include `replacesSelectionAuditId`
  alongside `expectedGeneration`. Use the current selection's `receipt.id`
  from `selectionReceipt`. The replacement requires verified start and end
  dates, headliners, lineup and status. Its scope also covers ordinary
  admission. Ticket status and URL can be omitted when evidence is missing.
  Keep the warning for review and never infer a sellout from missing stock.
  Supply fresh captures and the target's own registration and source authority.
  Rollback uses the full selection's receipt ID and restores only the
  roster it displaced.
  Both directions require an idle healthy source with no review pin or
  retry pause. They preserve the normal schedule. Automatic repairs cannot
  change scope. The audit and receipt digest bind this additional ID,
  so include it when reconciling an uncertain response.
- When both the parser and verifier need repair, an administrator can use
  `select` with `reviewedPageRepairCaseId` for either of these existing profiles.
  - A single HTML page with `directEntry` source authority, including an
    approved `entryFetchPath`. The `completeCandidate` verifier must require
    `startDate` and `endDate` and assign all its field roles to `entry`.
    `reviewOnly` is optional and its existing value is preserved.
  - A `reviewOnly` complete page sequence whose required fields include start
    date, end date, headliners, lineup, ticket status and ticket URL.

  1. Use the case ID and generation from the current
     [stored parser repair case](openclaw-lineup-review.md#stored-parser-repair).
     Register both repaired programs with an explicit newer `draftRevision`
     and recipe revision. Keep the existing binding and verifier execution
     mode. Record source authority for the exact new pair with the existing
     fields, evidence roles and effects.
  2. Build the ordinary executable `target` from the exact failed capture
     and its ordered acquisition receipts in the retained manifest. Use
     the replacement's registration and source-authority audit IDs, its
     sealed manifest and parser output digests, and the current catalogue
     baseline digest. Set the target expiration within both snapshots'
     retention windows.
  3. Submit the target with the case ID, expected generation and audit
     reason. The server replays both retained snapshots, checks that the
     parser output and independent proof on the healthy control match the
     original pair, and verifies the repaired result and edition dates on
     the failed snapshot. A stale case, live lease or pending review
     blocks selection. A successful selection preserves native backoff
     and records the two manifest digests in the selection audit. To
     reconcile an uncertain response, send the same fields, including the
     case ID, to `selectionReceipt`.
- To inspect or decide a staged candidate, use the [recipe review API](ingestion-agent-review.md#administrator-recipe-review-api).

Executable drafts use `recipe: { version: 2, recipeId, revision, engine:
"quickjs-wasm-v1", source }`. The `source` is the complete JavaScript parser
function `parse(input)`, stored as UTF-8 in the existing immutable revision.
Registration records its digest. For each executable revision, `preview`
runs the stored program on captures matching its registered binding, in
binding order with the entry first. It returns the parsed JSON or a bounded
failure code and the program digest. Registration and preview leave source
scheduling and activation untouched.

Native executable selection binds the registered HTML entry, any approved
linked input and a protected publication scope. For additive lineup output, keep the same
source, official artist paths, coverage and ordered observations as the
selected linked-lineup predecessor on the same captured bytes. A program
with complete dated cards instead binds the immutable review recipe and
its digest in `cardWitness`. On the original capture its output must
match that reader's exact order and dates. The same full-coverage
publication and identity checks continue to apply. A repair can supply
bounded card field or layout locators in the result while preserving
the approved card marker, title, edition and date grammar. A locator can
move when its original witness disappears. Surviving original witnesses
must identify the same nodes. Repair must also reproduce the original
result on the retained healthy input.

When verifying dated cards or comparing a linked-lineup predecessor, read
the full program entry up to 10 MiB. The reviewed reader still checks the
same HTML entry, edition, locators, interval and ordered credits. Its
document digest covers every byte, including trailing whitespace. Ordinary
declarative replay and rollback inputs keep their own 512 KiB limit.

To move a source that supplies only dates, use `recordSourceAuthority` to audit its
complete fields and effects for the exact proposed revision. An identical
review returns the original audit, including when its fields or effects are
submitted in a different order. Date selection
requires this audit, the exact direct evidence, and the catalogue baseline
that includes field provenance. Later executable revisions keep the approved
publication authority. The selection binds the registered
program digest, reviewed output, capture manifest and frozen catalogue baseline.
The ordinary worker pins the selected revision, acquires the approved
documents and runs the same stored parser. The capture quota and retention
apply to both the source bytes and the raw parser output. The durable
manifest keeps their digests and the bounded observation metadata needed
to verify an existing receipt. Verified native program observations can
retain their evidence for eight days to cover the ordinary weekly cadence.
The exact approved input is kept under the same bound as the initial repair
control until a successful native observation is available. The existing lineup review and
publication verify the exact edition, official links and allowed fields.
A successful unchanged date observation acknowledges the ordinary source
check and records its date evidence. A changed interval opens a protected review. Inspect it with
`inspectDateInterval` and submit the returned decision with
`approveDateInterval`. Corrections to published dates require explicit
confirmation and use the existing date publication and notification path.
An approved correction can become the healthy repair control when its
terminal receipt matches the latest completed check. Repair must preserve
the exact verified output and agree with the resulting catalogue dates.
Execution failures preserve the sealed attempt and use ordinary source
backoff. Previous reviewed revisions remain available through selection
rollback.

A direct official sellout notice can use `evidenceAuthority.stockStatement`
with the standalone reviewed field `ticketStatus` and the `publication` and
`otherNotifications` effects. The immutable authority identifies the exact
edition heading, whole-event sellout statement, publication marker and the
complete rendered text of the approved article. A unique editorial parent
contains the article and can include one reviewed preceding navigation block.
Additional material within this parent requires review. The witness verifies
the official canonical and Open Graph URLs, the ordered captured stylesheet
controls, and a bounded structure digest for the article and its ancestors.
The digest binds tag ancestry and every attribute, including IDs, classes
and data attributes that existing CSS can match. The verifier withholds stock
when captured inline CSS can match the article, its descendants or ancestors
through sibling, position or other external selector dependencies. It also
withholds stock when a relevant selector cannot be checked conservatively.
The verifier cannot detect changed external stylesheets at unchanged URLs.
Decorative images must also be explicitly reviewed. The program
output supplies its ordinary candidate. This lane supports only a stock sellout
from the notice. Missing or changed evidence stages a diagnostic without stock
facts. Keep this lane inactive in production until its protected diagnostic
handoff is verified. A bounded digest of normalized changes in the verified
editorial region distinguishes materially new wording from a repeated hold.
Only the digest enters the warning. Unverified structural changes keep the
ordinary diagnostic. Once a stock change publishes, it uses existing
festival notifications and schedules no playlist refresh.

For a stylesheet-only refresh, select an independently reviewed revision for
the same direct source, immutable binding, executable code and stock-only
fields and effects. The new capture must confirm the existing canonical stock
value under the new stylesheet digest. The runner also compares the whole
raw result with the prior approval, using the prior observation clock only
in memory. The new control records the actual fresh observation time. An
active lease blocks the refresh. Selection records both witness digests and
the prior approval, preserving the existing schedule and review history.
An inactive stock source can restore its last approved evidence authority for
that edition. A stylesheet refresh requires the approved recipe to be selected.

Deploying this API does not change any selection. Default-mode release checks
must read status only; exercise acquisition, selection and rollback on a disposable DB with mocked transport.

Recipe acquisition uses one PostgreSQL-coordinated slot per canonical HTTPS
origin across worker processes. Different bindings, editions and revisions
on the same origin share the slot and the same Retry-After pause. An acquired
slot covers DNS, the single request and bounded body consumption. Declarative
acquisition has a 20-second deadline and abandoned slots expire after 30 seconds.
Program collection allows 60 seconds with a 70-second slot. Early program observation
reserves four minutes for collection and execution. Transactions that retain or
recheck program evidence allow 120 seconds for replay and storage. Only
the current unexpired owner can release a slot or update its pause. The
database clock governs lease expiry and Retry-After; no database transaction
holds locks across network I/O. This is separate from the source lease and
does not change cadence or activate a source.

Replay accepts captured public documents only. It never follows a link over the
network. Route discovery selects exactly one previously authorized, captured
destination. Each document must prove its own edition. Each output carries
its source URL, observed time and document hash; it is a preview, not reviewed
catalogue evidence. Use `shared` captures to compare two revisions on identical
inputs (for example, when a selector changes). When an approved document route
changes, choose `per-revision` and supply a complete capture set for each
revision. Each set must independently pass its revision's route and edition
checks. The preview labels the comparison mode and returns both sets of
document evidence; differences on separate captures cannot be attributed to
recipe edits alone. Historical preview uses the immutable draft's original
route even after the source URL changes. Captures are not stored by the draft
repository.

Replay accepts well-formed Unicode capture text only. Its SHA-256 covers the
UTF-8 encoding of exactly the text fed to the parser; invalid UTF-16 surrogate
code units are rejected, not silently replaced during hashing.

A source decides how large and how deeply nested its page is, so evidence checks
must not read shared ancestors or content again for every match. Like browsers,
the host stops nesting at 512 levels and places deeper elements beside their
parents. The content of a template below that depth is not kept. Field matches,
act links, headings, date statements, organizer paragraphs and ticket cards that
contain each other more than eight levels deep are ambiguous and fail closed.
Where an approved selector can also match ordinary wrappers, only the matches
with the wanted text count.

For mixed-edition HTML, set the step's `section` selector to the specific
edition container. It must select exactly one element in the capture; year and
field readers are then HTML-only and each selector starts at a direct child
of that element (further ` > ` parts descend one level each). A scoped field
returns its section, year and field selectors with the year actually read from
the captured bytes. A neighboring section cannot provide the year or field
match. Choose selectors for the relevant edition boundary: markup alone
does not establish that the chosen container is authoritative. Document-wide
readers remain available for existing previews, but do not produce section
proof. Neither preview is permission to publish.

A declarative recipe may read a section-scoped HTML heading using
literal `yearAffixes` around one four-digit year, and read lineup labels from
the selected elements' `title` attributes. Missing or ambiguous edition
evidence, missing titles, and explicitly hidden matches fail closed. These
readers do not establish canonical artist identity. For selected titles, optional `assetPins`
require one exact caption, an anchor URL and exactly one direct visible
image with the matching URL. Pins are literal same-origin paths; replay
matches the captured attributes without fetching assets or reinterpreting
the caption. Only explicitly pinned captions are checked. This is parsed
HTML evidence, not proof of raw tag integrity, image content or alias
approval. Stored operational drafts reject these extensions; existing
recipes and retained manifests are unchanged.

A single-document ordinary lineup draft may pair a dated document title
with corroborated roster cards. The title must assert the exact edition
and consecutive valid calendar days. Each card needs a visible caption,
matching link title and card metadata, and a distinct root-relative artist
path; the engine does not navigate to those paths. The draft gate allows
these readers only together on this one-field path.

Review still requires an explicit mapping for every observed label.
On this path, an administrator may submit a null linked-identity digest
only for an already-announced ordinary roster member. The exact frozen
roster and unique global alias ownership must agree; ambiguous identities,
cancelled entries and wrong billing fail closed. An artist not on that
roster needs the existing linked-identity digest and reviewed addition.
An unchanged review produces a receipt but no catalogue publication.

The `lineupCardInterval` reader handles one required HTML entry document
with a unique scoped edition heading and an exact canonical URL. The document
title corroborates the edition. Within that section, bounded child selectors
resolve one group, its card slots and one visible credit and date per card.
All cards must report the same consecutive, valid interval. The diagnostic
retains both endpoints, the card count and the evidence locator with the
ordered ordinary lineup credits. Collection completeness describes the
captured cards.

The protected path requires one exact registered source URL and no fetch
alias, discovery or header override. Selection compares the supplied capture
with the current edition interval. Staging and approval require native
acquisition evidence from that URL without redirects and compare both date
endpoints with the frozen and current catalogue. Missing or contradictory interval evidence
blocks the decision.

A reviewer maps each sealed label to its one current canonical owner. The
transaction verifies uniqueness in the bounded global name and alias registry.
Apostrophe style and one trailing dot do not make a different name.
An already-announced ordinary member can use the roster-only identity check.
By default the review can only record an exact unchanged roster.

For additions, register and select a distinct immutable recipe revision with
`lineupCardInterval.reviewPolicy: "additive"`. This option requires verified
linked identity proof for each new artist. Omissions, reordering of retained
credits, cancelled entries, other billing and additions to a final roster are
blocked. Only an editor's decision makes a roster final. A `COMPLETE` record without
that decision takes additions, and the first one makes it `PARTIAL`. The edition must already be published as partial or confirmed before
an addition can apply. New artists append in source order without moving
existing catalogue rows. The publication and terminal audit retain both source
and canonical order for this exact binding. A later review verifies that
receipt and uses its stored source order while its canonical order still
matches the locked roster.

A changed approval records the lineup publication and observed freshness, the
standard durable playlist refresh, artist-follow and festival-follow work, and
the audit receipt in one transaction. Workers own delivery and provider calls.
An unchanged review records only its audit. The original intent returns the
same receipt on replay. Source selection and rollback use the existing
generation and lease fences.

The offline `headliners` field uses an explicit selector in a unique edition
section of a required HTML document. It retains the matched labels and their
locations separately from ordinary lineup observations. The edition and
labels must be visible text; incomplete required collection suppresses the
headliner observation. The selector is part of the sealed recipe, not a
heuristic based on card order. This does not resolve artist identities,
reclassify existing entries, or authorize publication; operational drafts
reject the field.

The offline `groupedLineup` profile reads both billing groups from a single
direct, registered HTML entry. Its recipe declares the exact title
date grammar, weekday labels, day and act selectors, official act path prefix,
and explicit billing labels. The canonical document must prove one closed
edition interval. Every calendar day needs one visible group with a matching
weekday. Each visible same-origin act route in that group must match the
configured act selector. Each selected act needs one known billing owner and
one unique same-origin act route.
An act's label comes from its visible text or one image whose title and
configured alternative-text label agree. Failure of any witness suppresses both
billing observations.

Operational drafts reject the profile. A combined date, billing and ticket
recipe requires its own parity and protected publication path.

The offline-only `ordinaryAdmission` diagnostic matches an exact product
label and one of two distinct explicit stock statements. Its bounded selectors
and literals belong to the immutable recipe. A single section in one required
HTML document must supply the edition, product label and stock text. Missing,
ambiguous, hidden or unrecognized evidence produces no ticket observation.
A link alone is not stock evidence. Sealed replay retains the source URL,
capture time, document digest, and edition, product and stock locators.
The URL identifies the evidence page, not a verified checkout destination.
Operational drafts reject the reader and the existing lineup/organizer review
does not consume its output; this diagnostic grants no publication authority.

A separate priced admission reader uses a bounded English day range
from visible HTML. Multiple selected ranges must agree on both endpoints.
The priced-product reader uses fixed selectors and literal product labels
within that document. One of the configured literal full-payment labels,
the price and an enabled Buy anchor on the configured seller route must
appear in one visible offer row. Multiple qualifying rows for a product must
agree on amount and seller. An optional card section must select one visible
container within the edition section before the bounded card search.
A disabled control or enclosing element cannot prove availability. The recipe
preserves the seller route without a query and never requests it. It keeps
unrecognized or unproven stock unknown. A sold-out label with an active trusted
Buy control leaves that product unknown. A group is sold out only when every
configured ordinary product independently proves sold out.
Existing literal-text admission diagnostics retain their original format.

### Protected linked admission observation

Administrators can register the priced profile with `linkedAdmission: true`.
It authorizes exactly a dated HTML entry and one HTML child on the same origin
whose visible interval independently matches both entry dates. The exact
registered source must bind to the current edition without fetch overrides.
The version 4 catalogue baseline must still match the locked current edition.
An observation can fill missing dates. A dates-only observation that differs
from an existing date can stage without a parser failure. Its correction
remains blocked until both documents establish the same interval.

The worker requests only the declared child route when one visible, enabled
anchor proves that route within the entry scope by default. A linked admission
recipe can instead declare an exact `matchCount` of two to four anchors. Each
must be visible, enabled and use the same literal authorized URL. A supplied
document base, a partial set, differing targets or different URL forms block
this proof. Where the expected anchors are absent, the entry can still prove
dates by itself. An approved child remains required, and a failed fetch
uses native failure and backoff. Shared-origin denial defers the source without
a failure increment. A date-matched child with incomplete stock proof retains
its interval and unknown stock.

The native v2 manifest binds exact request and final URLs and retains the
homepage digest and interval, the link selector and its outcome, and the child
digest, interval and stock state when captured. Replay derives and verifies
those facts from the same immutable bytes; the administrator can inspect them
on the pending candidate. Only the exact native worker capture can stage a
linked admission candidate.

For `linkedAdmission`, use `inspectLinkedAdmission` with `candidateId`,
`captureId` and `manifestSha256` after the native attempt has completed. It
returns the bounded changes and exact intent. Send that intent and candidate
ID to `approveLinkedAdmission`. Set `confirmDateCorrection` to `true` only
when deliberately approving a plan that changes an existing date. Otherwise
send `false`. Approval checks the active generation, completed attempt,
immutable discovery and evidence, and current version 4 catalogue baseline
again under the same locks and transaction. The exact intent, confirmation
and approving administrator recover the original receipt after capture body
expiry or rollback. The ordinary candidate read also retains that decision.

A homepage without the approved link can fill blank dates. A correction
requires corroboration from the exact declared child. Only a verified exact
linked ticket page can update the public ticket URL. Unknown stock leaves the
status alone. Any actual change writes only the applicable dates, ticket URL
or status with their sealed provenance and advances edition freshness only
when newer. The existing durable notification outbox records qualifying date
moves, sale and sold-out work in the same commit as the terminal receipt.
A URL change alone sends no sale notice.
Changed admission does not enqueue playlist work. No-op approval records a
receipt without extending catalogue freshness or creating effects.

The [scoped Clawdbie operator path](openclaw-admission-review.md) uses the
same protected decision transaction for an exact persisted importer event.
Production activation remains gated on reviewed migration differences and
the live acceptance in #881.

### Homepage archive observations

The `archiveWatch` recipe accepts one exact HTTPS homepage for a current
manual-review binding without fetch overrides. The visible dated hero and its
adjacent location, published embedded edition object and structured event must
agree on one year older than the registered edition. The recipe declares its
source-specific selectors, embedded property names, displayed names and
structured event type. The reader scans the raw document for current and future
year markers and also checks decoded markup and rendered text. Embedded or
structured scripts inside templates, noscript or an inert subtree cannot prove
the archive. An explicitly configured repair can restore one missing outer
structured-event brace only when the parsed object satisfies the complete event
proof. Replay retains the older year without treating the individual dates as
current facts.

A single required archive entry can explicitly set `access.maxBytes` to
1048576. The structured archive rule can also set `embeddedMaxBytes` to
786432 for one active embedded JSON script. Omitting either opt-in keeps the respective
512 KiB or 64 KiB limit. Structured event JSON-LD keeps the 64 KiB limit,
and the full acquired page still supplies the current and future year veto.
A bounded archive entry may bind an exact same-origin `entryFetchPath` in
a new reviewed revision. The original source URL still identifies the
observation. Acquisition receipts and replay require the explicit physical
URL for both request and response, with an empty redirect chain.

The `mediaCohort` archive profile uses the exact canonical homepage.
Its recipe declares separate media and news sections, a dated same-origin
media path, and the marker that ties each poster filename to an edition.
At least three distinct poster paths with the same older edition year must
agree with the first visible semantic heading in the scoped news section.
An optional final brand image needs its own declared filename prefix and
visible label. This image contributes no edition year.
For this profile, structural HTML IDs and classes are ignored
when scanning for future years. Text, links, scripts and abbreviated poster
year markers still veto a quiet archive if they indicate a current or future
edition. The reader decodes bounded active JSON strings and routes unreadable
JSON, contradictions and missing evidence to review. The sealed proof uses
the existing archive outcome and supplies no catalogue facts.
The normal protected archive selection requires exact direct evidence for
this profile. Select a registered source only after its operator destination
is verified.

The `reviewedRecap` archive profile covers a page whose responsive recap
images have immutable reviewed paths but do not encode an edition year.
The recipe identifies the pinned artwork group, complete visible recap
banner, edition badge and ordered news cards with their routes, titles and
publication dates. The artwork contains visible images in static wrappers
with only padding declarations. The complete visible text of each news
card must agree with the reviewed title and date. The dates must descend
within one older year, and the badge must agree. Changed media or news,
unreadable dates and current markers remain in review. A matching recap
proves only the past year and supplies no catalogue facts.

A confirmed archive completes the native schedule as successful `UNCHANGED`
and records the sealed observation and acknowledgement. The recipe skips the
empty pending candidate. Hidden hero markup, inert marker scripts and
encoded current-year claims lead to manual review. An uncertain page with HTTP 200 keeps
the same healthy cadence. Its exact source, immutable recipe and sealed
document evidence identify a review case, with the latest completed `REVIEW`
candidate behind the [manual handoff](import-conflict-agent.md#homepage-archive-observations).
Identical unresolved observations update the candidate without repeating the
accepted notice. Once a verified rejection exists, identical observations
retain their own review attempt and link to that receipt without staging
another candidate. Changed sealed evidence, a new generation or a confirmed
quiet archive ends the previous case. A required fetch failure records the
native failed attempt and backoff and cannot replace the last successful proof.
Neither branch writes catalogue facts, subscription notifications or playlists.

A scheduled direct HTML entry can carry an independently verified notice
without proposing catalogue changes. Audit the sole field `diagnostic`, the sole
effect `manualReview` and the verifier digest. Select an empty `allowedFields`
with `storedVerification.reviewOnly` and `storedVerification.diagnosticOnly`.
The original candidate must contain only one warning and no evidence, years,
billing flags or facts. The warning repeats one visible, edition-specific
statement of at most 320 characters. The verifier confirms the same text through
its entry location, scope and year with an empty claims list. A mismatch fails
collection. The normal signed warning hold handles each episode once.
The exact verified notice can serve as a repair control. A parser replacement
must preserve that control and match the pinned verifier on the failed document.

For a recognized holding page without an edition announcement, additionally pin
`storedVerification.noAnnouncement: true` in the same empty diagnostic scope.
The parser must produce no warnings, claims, years or evidence. The independent
verifier must identify the specific holding page and return exactly
`{ "status": "noAnnouncement" }`. Only that agreement on a nonempty direct
HTML capture records an unchanged observation without a notification. A new
announcement, unknown markup or disagreement requires investigation through
the normal parser failure path. Neither mode grants any publication rights.
Both modes also serve a `manual_review` source.
With `storedVerification.proposePause: true` a notice can also
[propose a pause of its edition](design/festival-hiatus-display.md#collection).

An executable candidate may take over a direct archive check
with `evidenceAuthority.archiveOnly: true` and an empty `allowedFields`.
The source must still be a current, directly acquired `manual_review`-only
binding. The protected scope receipt must approve an empty field set and the
sole `manualReview` effect. The program returns the original empty candidate,
with warnings only when the old recognizer calls for review. The captured
document may use an explicitly approved direct physical entry while retaining
the original source URL. The ordinary candidate worker acknowledges quiet
observations and sends no-fact warnings to the protected warning hold.
An initial warning authorizes only this scope and does not create a healthy
repair control. Fetch errors keep the archive failure audit and native backoff.
Replacing a broken recognizer requires a reviewed program selection because
its empty output alone cannot prove an automatic repair.
The approved archive-only scope can use up to 10 MiB for one
direct HTML entry when the immutable binding explicitly opts in. PostgreSQL
verifies the exact V3 seal, entry bytes, approved route, active source and
selection receipt, and the initial control or worker claim before accepting
the entry and its single permitted worker result. The existing aggregate
capture quota and expiry still apply.
When replacing a declarative archive, selection compares both results on
the same verified V3 entry at the program's page limit. The prior reader
checks the entire page for current or future markers and retains its own
embedded JSON limits. Selection requires the same logical and direct fetch
URLs and binds the original declarative revision and pair digest for rollback.
It creates no V2 capture for this comparison. Declarative rollback still
requires evidence within the prior recipe's own limits. Operational
attempts run the selected program.
If the former route redirects, establish a working reviewed declarative
revision on the new direct route first. Its historical predecessor and
previously sealed captures retain their original route and digests.

Offline diagnostics report a collected, failed or not-attempted outcome for
each graph step. Linked steps are required unless the pinned recipe marks
them optional; the entry step is always required. A failed step contributes
no fields and its descendants are not attempted; independent successful
steps retain their own evidence. A malformed parser input reports its declared
format, capture digest and acquisition time, without returning the body or
counting the document as collected. A missing capture has no such proof.
When a parent was successfully collected but discovery fails, diagnostics give
the parent step and digest, exact selector, authorized destination, and the
failure category. They never return the rejected link or base URL, or count
the failed attempt as discovery evidence. Required collection completeness
does not prove roster completeness, section-local edition evidence or publication
eligibility. Diagnostics are not accepted as activation receipts. Strict replay
requires every applicable step to succeed.

Offline parity can also exercise a two-document HTML recipe with one
required declared child. Its exact same-origin path appears in both the
binding and the recipe's `declared` access rule. The child can be collected
only after the required entry proves its edition. Entry markup does not pick
the route. A missing required child makes the collection incomplete and its
typed acquisition failure is retained when the entry was collected.

The declared child keeps the 512 KiB body limit unless its access rule
opts into `maxBytes: 1048576`. The entry keeps its 512 KiB limit and the
per-run aggregate remains bounded by 2 MiB. The same acquisition deadline,
origin budget, direct-response and response-format checks still apply.

The offline sealed-replay helper verifies restored inputs against a manifest
digest obtained separately from a trusted run record. The v1 manifest binds the
exact validated recipe/binding pair, diagnostic engine version, original expiry,
and each supplied parser input's authorized URL, format, acquisition time,
UTF-8 length and digest. A discovery-only page or a malformed input is still
included if acquired. Before any parser runs, the helper verifies all supplied
inputs and rejects corrupt, extra or mismatched documents. A missing manifest,
a missing expected document and expiry have distinct unavailable outcomes.
Expiry is inclusive and checked against the caller's trusted clock. A valid
restore can reproduce a parser failure; it cannot fetch a replacement input.

New native worker captures use manifest v2. Each descriptor additionally binds
the requested and final URLs (identical for the direct transport), empty
redirect history, HTTP 200 status and a bounded, normalized Content-Type
media type if present. Parameters, cookies and all other raw response headers
are not retained. The transport does not follow redirects or retain non-200
responses as parser inputs. A present Content-Type must match the pinned
parser format: HTML or XHTML for HTML, and application/json or an application
+json media type for JSON. A malformed or mismatched type yields the typed
`unexpectedContentType` diagnostic without retaining the body. An absent header
does not change the pinned parser or edition-proof requirements. The header is
not evidence of a verified fact. Supplied administrator captures and historical
manifests remain replayable without requiring new HTTP metadata.
When a native run retains at least one document, its manifest also seals
typed acquisition failures for steps with no parser input. It retains only
the step identifier, failure category and the applicable HTTP status or
shared-origin retry time, never an error message, failure body or raw header.
Offline replay and an interrupted worker handoff retain those diagnostics
without re-fetching; they do not count as evidence or change review eligibility.

Declared-child replay requires v2 direct-response receipts. The sealed
descriptor for a larger child carries its exact byte limit and replay
checks it against the immutable pair. Existing pair and manifest digests
keep their original format. Declared-child recipes remain offline-only
until the protected composed review supports activation. The larger native
archive entry instead uses the existing direct v2 descriptor with its explicit
byte limit. For v2, PostgreSQL permits a body above 512 KiB only for that entry when
the sealed descriptor identifies the exact route, position, length and SHA-256.

The internal capture store can append an immutable run record for a registered
recipe draft and store its exact UTF-8 parser inputs in separate PostgreSQL
payload rows. The trusted run record retains the pinned draft reference,
manifest, digest, administrator identity and expiry even after payload deletion.
New captures require the currently authorized source/edition; historical replay
uses the pinned draft, not the current source URL. Administrator replay and
purge require the existing administrator capability. A claimed worker can
store and stage only its own attempt-bound inputs. There is no public route.
Use only inputs from an approved public acquisition;
integrity verification does not screen content for private data or credentials.

Declarative recipes retain at most four inputs and 2 MiB per run. For executable
V3 captures, apply `20261221140000_importer_program_page_budgets` followed by
`20261221160000_stored_program_execution_budgets` before allowing
larger writes, and `20261223170000_importer_script_pages` for larger scripts. The database checks larger bodies against their seal, selection,
source authority and control or worker claim. Existing manifests and payloads
need no rewrite. Keep a compatible reader while larger snapshots remain active.
Each run requires a future expiry at most seven days after **each** ordinary acquisition. Verified
program controls retain their existing eight-day bound. The internal store
enforces a shared 256 MiB logical payload ceiling and a second ceiling per
`FestivalSource.id` across all revisions, attempts and administrators. Each
document and retained executable result costs its UTF-8 byte length or
32 KiB, whichever is greater. Packed sequences pay at least the sum of
the original document charges and at least the physical row charges.

Ordinary writes stop at 160 MiB per source, including prior controls.
This fits an approved control, a healthy run and a failed run with 50 MiB
of input each, including result and document charges. Only an approved
program selection may use an additional 54 MiB for a replacement control,
bringing that source's ceiling to 214 MiB. The shared ceiling still applies.
A source at its ordinary ceiling leaves 96 MiB of shared capacity for
other sources. At the higher ceiling it leaves 42 MiB. Other sources can
consume shared capacity needed for a replacement.

The manifest, charge and persisted bodies use the same validated snapshot.
The serializable write checks both totals together. Exceeding either limit
aborts the write, including any enclosing selection. Concurrent stores may
instead receive a serialization conflict. Existing over-limit captures
keep their original expiry and remain available for replay and repair.
Expired bytes count until purge actually removes them.

At expiry, replay returns unavailable without reading the payload. Purge
removes only expired bodies and preserves audit lineage. The internal batch
operation uses a trusted clock and removes at most 32 bodies per call, oldest
expiry first among unlocked rows. Concurrent batches skip locked bodies: a
count of zero means nothing was removed by that call, not proof that no
expired bodies remain. The native due path runs this batch; see the native
execution contract below. Restoring a
pre-expiry snapshot does not extend the original expiry. The logical budget
does not bound database files, audit manifests, WAL or backups.
Measure real retained usage before widening the cohort. A rollback to a smaller cap
can refuse new captures while retained usage exceeds that cap. Keep the existing expiry and
purge policy during recovery. Before enabling
production capture, approve operational quotas and purge cadence, access and
backup-retention controls, and verify an isolated restore under those controls.

The internal activation operation requires an administrator, the expected
selection generation, a concise non-sensitive audit reason, and successful offline replay against the exact target
pair. The audit records the old/new generation and revision plus the documents
supporting the replay, including discovery-only steps. Activation rejects
future-dated capture evidence. Registration, selection and pinning reject
archived editions and require the currently registered route. To roll back
across a route change, an authorized source configuration change must restore
the earlier route before selecting that revision with its own evidence.
Alternatively, clear the selection to leave it inactive. The generation
advances even after deactivation, so delayed operators cannot overwrite a
newer selection. A selection snapshot binds one immutable pair for a future
attempt even if the pointer changes later.

Linked admission selection also requires `target.admissionEvidence` from the
reviewed retained acquisition. Supply `version: 1`, the retained v2
`manifestSha256`, its `expiresAt`, the two direct `acquisition` receipts,
and `baselineSha256` computed with `jsonDigest` over the frozen
version 4 catalogue context. The service rebuilds the exact manifest from the
submitted homepage and approved child bytes. It checks capture age, edition
dates, direct routes and verified ordinary stock under the current edition
lock. The existing protected admission planner must produce an unchanged
case against that same baseline. A missing child, unknown stock, expired
capture or changed baseline leaves the selection and its audit untouched.

The selection receipt binds the complete evidence identity and records the
verified observation without storing page bodies. Use the same evidence in
`selectionReceipt` to reconcile a lost response after expiry or rollback.
Production selection also requires the deployed and verified Clawdbie
receiver and the cutover controls in #881.

### Protected archive selection

Archive selection uses the same protected `select` and `selectionReceipt`
operations. Supply `target.archiveEvidence` with `version: 1`, the retained v2
`manifestSha256`, its `expiresAt`, the single direct HTTP 200 proof in
`acquisition`, and the reviewed `expectedOutcome`. For an older archive the
outcome includes its observed year and whether the reader recovered the
outer event brace. For a review case it includes the exact typed reason.
Rebuild the manifest from the exact retained homepage bytes and capture
timestamp through the approved acquisition boundary. The service replays
those bytes against the immutable recipe for the enabled, current
manual-review binding and checks the sealed outcome against the reviewed
one. Empty, expired, failed, redirected or mismatched evidence cannot select.

Selection records the document identity and verified archive proof without
persisting the submitted body. It preserves the native due time and leaves
existing review dispositions intact. The first ordinary claim decides
whether there is a new archive case to deliver. Reconcile a lost selection
response with the exact original input, including its evidence. Roll back
with the current generation and `target: null`.

Before reverting to an application release that lacks the archive size opt-in,
clear that active selection. Keep the additive storage migration and sealed
history in place. The older application cannot replay the new revision.

When an activation response is lost, the internal read-only receipt lookup
requires the original administrator, source, expected generation, target,
reason and complete capture inputs. It matches a versioned intent digest in
the audit (canonical capture order, exact document strings and capture metadata),
without rerunning extraction or consulting the active pointer. Each operation
copies the submitted source, actor, generation, reason and capture data before
awaiting database work, so validation, replay, audit and receipt resolution use
the same intent. It does not retry
activation or establish ongoing permission for a historical selection. Older
audit entries without an intent digest cannot produce an exact receipt.

An opt-in recipe claim commits an immutable, uniquely identified attempt pin
in the same transaction as the native lease. The pin identifies the exact
source and revision pair, the selection generation and the claim time. The
draft preserves the edition and authorized binding even after source edits or
rollback. A denied claim creates no receipt, and a failed receipt insert rolls
back the lease. Expiry, reclaim, release and completion can clear or replace
the live pointer but do not rewrite history. A receipt records a claim, not a
successful fetch or an authorized observation.

New claims also retain a versioned catalogue comparison baseline from the
same repeatable-read transaction: edition identity, dates, status and
completeness, the date-matched organizer name and the ordered roster's artist
IDs, billing, position and status. Version 2 also preserves the public
catalogue name and aliases of each artist already on that edition's roster,
so later catalogue edits cannot change those historical comparison inputs.
Version 3 also pins the organizer publication ID, even when its dates differ
from the current edition. This detects a provenance-only change before apply.
Version 4 adds ticket status, URL and a digest over the ordered provenance
rows for those two fields (up to 2,048 rows and 256 KiB serialized). The
claim code selects version 4 for registered linked admission. Other native
profiles still write version 3. Preflight compares the same version
as the original pin and does not add ticket data to earlier pins. A changed
ticket value or ticket provenance invalidates the version 4 baseline; unrelated
provenance does not. This comparison alone does not grant ticket approval.

Artist identity evidence is roster-scoped: it cannot establish global alias
uniqueness, resolve new artists, or authorize publication. The baseline
does not snapshot credentials, source bodies or private user data. The exact claim fails without taking a lease if the baseline exceeds
2,048 roster entries or 256 KiB of serialized JSON. The ordered due worker
records an inapplicable selection or unusable baseline as a pre-attempt
error and applies native backoff in the same transaction, so later due
sources can proceed. When a busy or paused shared
origin denies acquisition, the worker defers its next run without touching the
previous success, last attempt or failure counters, even if it already captured
a document. Any sealed inputs and diagnostics are retained for offline replay,
but the deferred collection cannot create a new review candidate.

A capture quota refusal rolls back the entire snapshot. The worker records
`deferred` with reason `captureQuota` only for its live lease, pinned attempt
and active selection. It releases the lease and sets a retry one hour ahead,
preserving a later scheduled slot even for early observations. A longer shared
origin pause still applies with the existing weekly recheck. The same transaction
blocks manual retries during the pause. The next due source can proceed without
changing the refused source's freshness or failure counters. No review or
repair event is created for missing evidence. Other database errors retain
their normal recovery path.

If an earlier worker already staged the exact capture before interruption, the live fenced
attempt can finish that partial review handoff without reacquiring or refreshing
the source. Version 1 remains readable
without names or aliases, and older pins may have no baseline at all. Never fill these
gaps from the current catalogue. Check current catalogue preconditions
separately at apply time.

An administrator can retain one capture set for a live recipe claim by
supplying the original attempt ID, owner and lease revision. Capture storage
checks the matching source, draft and selection generation while holding
their lease and selection locks. Inputs must be acquired at or after claim
time. The store writes the immutable attempt reference and manifest with
the payloads; it does not persist the lease owner in the capture record or
change source state. The claimed worker can retain its own bounded acquisition
under a distinct runtime label, without borrowing an administrator identity.
The original manifest remains replayable until its
expiry even if the worker releases the lease or the recipe rolls back.
A successful administrator-only replay of a linked capture returns the
historical attempt identity and its validated claim-time baseline alongside
the extraction preview. An older linked pin reports a null baseline;
unlinked draft previews have no attempt metadata. Replay rejects a malformed,
unsupported or wrong-edition/year baseline rather than substituting live data.

Comparison version 1 reports whether each observed lineup name has no, one,
or multiple exact name/alias matches in the pinned roster. Matching uses the
same Unicode and whitespace normalization as extraction but is case-sensitive.
Several spellings for one artist do not create an ambiguity; the same spelling
for distinct roster artists does. The organizer comparison reports same or
different text against the pinned date-matched name, not organizer identity.
Missing observations stay distinct from unavailable historical facts (including
lineup identities in baseline version 1). Comparison neither infers roster
completeness or removals nor resolves global identity, creates a candidate,
or grants review or publication authority.

Recipe-mode workers acknowledge success or failure with the source, revision,
selection generation and attempt ID from the original claim. Completion locks
the matching selection and checks the live attempt ID, owner, source revision
and expiry. Rollback to the same revision does not revive an old attempt.

Internal [recipe review staging and rejection](ingestion-agent-review.md) link a
nonpublishable candidate and its audit history to the original attempt and sealed
capture. The internal claimed worker uses the pinned transport and shared
origin budget, seals its inputs and requests pending review. Repeating the
same live claim stages the already sealed capture without a second fetch.
Completion of a staged candidate is separately fenced and atomically releases
the lease while recording which pin may proceed to review. Optional collection
failures retain the supported evidence but preserve the last successful check
time and use the native failure backoff. The attempt remains in review while
its run is recorded as partial, not successful. Sealed replay distinguishes a
missing acquired input (fetch) from invalid extraction evidence even after
interrupted staging. Completion does not apply the candidate or update canonical
field freshness. The native due scheduler dispatches the
exact pinned recipe of explicitly activated sources only. Before claiming work, each due invocation uses
the database clock to remove up to 32 expired capture bodies without deleting
manifests or audit rows. This also runs on idle ticks, without a separate timer.
The protected decision is separate: the organizer-only path
records the producing document's observation time even for a no-op, without
refreshing unrelated fields or the source's last success. The reference
fixtures cover a lineup page and a multi-step organizer source.

The separate acquisition preflight accepts an injected one-request transport (no
default network adapter). It requests validated routes only when the existing
replay confirms their discovery evidence. It does not follow redirects or
retry requests; a shared instance admits one in-flight request per origin,
including body reads, and honors a rate-limit pause across binding revisions.
The test transport exercises this contract, including deferral and resumption.
This preflight does not persist responses, provide DNS/connection policy, or
change the native scheduler, source freshness, or publication.

The native acquisition capability takes an authorized binding revision, performs
one direct HTTPS GET to an exact listed path, and uses the importer's
public request identity without inheriting source headers, redirect behavior or
retries. It rejects non-public or mixed DNS answers and dials one checked literal
with TLS and the HTTP Host tied to the registered DNS name. It takes only a
complete HTTP 200 as parser input. It asks for an unencoded body but also decodes
gzip, which some site caches send regardless. The document limit applies to the
decoded bytes. It rejects any other encoding and a range response
(`Content-Range` or `multipart/byteranges`) even if its status is 200, and
passes Retry-After through to acquisition. The claimed worker uses this
transport with the shared PostgreSQL origin limiter; this does not change live source selection or publication.

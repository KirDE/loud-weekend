# Ingestion source health

Scheduled ingestion runs inside production and stores attempts, candidates, evidence, changes and the
state of each source in PostgreSQL. One source runs per call. A failure affects only that source.

- A failed check retries after 1 hour, 6 hours, 1 day, 3 days and then weekly. A response with
  `Retry-After` can move the retry later, for every source on that website and by at most seven days. A
  deferred check is not a failure and creates no candidate.
- An unexpected error in a scheduled check is a failed check too (`post_attempt_error`), so the next due
  source can run. A page that the importer's own parser cannot process is a `parser_error`.
- If the catalogue or the review state no longer matches when the result is staged for review, the source
  becomes due again after 30 seconds. This is not a failure. If the importer cannot record the result of
  a check, it only releases the source and leaves its schedule unchanged.
- The audit entry `ingestion.recipe.collection-failed` names the failing step and its reason, also for an admin
  refresh, or the name and code of an unexpected error in a scheduled check. `ingestion.recipe.claim-refused`
  states why a check could not start, for example because the approval no longer matches the selected recipe.
  For a recipe with camping or arrival facts it names a changed city, country or official host of the festival.
  Neither entry contains page text or the message of an unexpected error.
- After 21 days of failures the source is marked deprecated. Its weekly checks continue, and the next
  success clears the mark. Published facts stay. The site shows an edition as deprecated only when all
  its enabled sources are.
- A successful check without changes counts as a success and resets the failures.
- `scripts/ingest-festivals.mjs` writes one `summary.json` per call with the outcome and its reason. A failed
  source ends the call with exit code 2. The summary contains no address, credential or page text.

## Public source checks

Festival pages and `/data-quality/` use the newest run that proves a source for its current edition. The check
time is the end of that run, also when a review accepts it later. Any other run leaves the earlier check in
place. The check is overdue when the cadence of the source has passed since then. A failing or deprecated
source counts as overdue at once. A page can show that a check is overdue or was accepted by a later review
up to five minutes late, because pages
[reuse the catalogue read](performance/catalogue-mobile.md#reuse-between-requests).

| Outcome of a run | Counts as a check |
| --- | --- |
| Unchanged, or published without a review | Yes, if its candidate stores evidence for exactly this edition |
| Unchanged dates from a date recipe | Yes |
| Waiting for a review, also while on hold | No, because nobody has confirmed the result |
| Review accepted, with or without a change to publish | Yes, unless an optional step of the run failed |
| Review rejected or superseded | No |
| Page about another edition, holding page or no evidence | No |
| Failed, blocked or deferred | No |
| Approved [notice of a pause](design/festival-hiatus-display.md) | Only for the dates on the festival and home pages |

A source whose runs all wait for a review therefore becomes overdue. Attempts of the retired importer count only
by the first row.

The page of a paused festival names the time of its approved notice, or of a later check. Later runs that read the
same notice do not change this time. The home page names the newest date of all current editions.

## Lineup pages

A check can succeed on a page that shows only part of the bill. The optional `lineupPage` of a recipe binding
states what the recipe reads:

| `lineupPage` | Meaning |
| --- | --- |
| `full` | The page on which the organizer lists every announced act |
| `excerpt` | A teaser, a home page or a news item with fewer acts than the official bill |
| absent | Unknown: nobody has compared the page with the official bill |

Compare the page with the official site before you state a value, and leave it out for a recipe that reads no
lineup. To change it, [register and select](ingestion-persistence.md#administrator-recipe-api) a revision with a
new binding revision. The review evidence of a pending candidate repeats the value.

- An `excerpt` may only add acts, because an act that it leaves out is not a withdrawn act. An executable recipe
  has to return `artistListMode: "additive"`. Otherwise its result is refused with
  `programCandidateEvidenceUnproven`, also when you select the revision.
- `full` describes the page. It does not mark the lineup of an edition as final.
- **Parser diagnostics** in the admin console lists each enabled source whose selected recipe reads an excerpt,
  and counts the full and unknown pages.

## Current editions without dates or lineup

**Parser diagnostics** in the admin console lists each current edition without dates or without announced acts, and
one reason for each of its enabled sources. The reason uses only stored facts about the newest run of the source at
its present address. It describes the source, not the missing field.

| Reason | Stored fact |
| --- | --- |
| No active source | The edition has no enabled source |
| No recipe selected or setup incomplete | [The importer cannot claim the source](#sources-the-importer-cannot-claim) |
| Last check failed | The last check failed, also if only an optional step failed |
| Not checked yet | No run is stored for this address |
| Page read, but it shows another edition | The result names only other years, or an archive check found no newer edition |
| Page read, nothing announced yet | The recipe [recognized a holding page](ingestion-persistence.md#homepage-archive-observations) |
| Result waits for a review | The result is pending, also while on hold |
| Reason unknown | Any other run, for example unchanged dates from a recipe that reads no lineup |

Only "nothing announced yet" is a statement about the organizer. It needs an unchanged run of a recipe that was
selected with `storedVerification.noAnnouncement`. A failed check never means that the organizer is late.

## Acts missing from the official pages

**Parser diagnostics** in the admin console lists published acts that no enabled source of the current edition names
any more. It compares the bill with the newest stored roster of each source, also of sources that only add acts. An
edition appears only if its pages still show at least three quarters of the bill, because a page with fewer acts is
a teaser. It is left out while a page has not been read for this edition or its newest result waits for a review.
An alias counts as the same act.

Open the linked page before you decide:

- The page shows the full lineup without the act, or a notice says that it is cancelled: remove the act with a
  [festival draft](admin-access.md#festival-and-link-drafts) and name this page.
- The list shows a similar name from the page: add an alias, or join the two artists.
- The page still shows the act: the program misses it. Repair the program.

## Sources the importer cannot claim

`due-health` returns counts only. `unknownParserKeys` counts enabled sources without a selected recipe or
with an incomplete configuration. The importer never claims these sources and reports no failure for them,
so the count must be zero. The [review queue](ingestion-agent-review.md) lists each of them as an
`unverified_source`. Select a recipe or retire the source with `retireSource`, both in the
[recipe API](ingestion-persistence.md#administrator-recipe-api).
The other due and lease counts cover claimable sources only.

## The page of one source

**Parser diagnostics** in the admin console lists every enabled source with its edition, address and state. Failing
sources and those that the importer cannot claim come first. Each entry opens `/admin/sources/<source ID>/`, which
only reads the database. It shows:

- the next step for this state, with the name of the [recipe API](ingestion-persistence.md#administrator-recipe-api)
  operation or repair case that helps. The page does not run it. A failure from before the current selection does
  not count, so the page then says to wait for the next check.
- the state of the checks. "Working" means that the importer can read the page. It does not mean that the published
  facts are current.
- the selected recipe with its document roles, its [lineup page](#lineup-pages) and the recorded source authority.
- the last 20 selections and the recipe that the selected one replaced directly. A first selection, or one
  made after a deselection, replaced none. A rollback is a new selection and must prove that recipe again.
- the last 20 checks, including refused claims, each with its reason, the capture and the candidate. A document that
  could not be fetched also has its role and HTTP status, if the importer recorded them. A recipe or program that
  cannot read a page names no document. The outcomes are those of the
  [source metrics](source-metrics.md#runs-and-cost-windowrevisions).

The page contains no page text, program source, account or message of an unexpected error. Add a sentence in three
languages to `components/sourceCopy.ts` for a new reason code. Until then the page shows the code itself.

## Longer periods

[Source metrics](source-metrics.md) cover field ages, the cost of the runs and the maintenance time.

# Source metrics

The report shows how well the importer covers its sources, what the live runs use and how long maintenance
takes. It reads PostgreSQL only. It has no effect on cadence, approvals, freshness or providers.

Editors and administrators read it as JSON:

```sh
node scripts/admin-operator.mjs GET "/api/admin/source-metrics/?from=2026-12-09&to=2026-12-23"
```

`from` and `to` are UTC days, both included. Without them the window is the last 90 days. `window` and
`maintenanceItems` belong to this window. `current` is the state at `generatedAt`.
The report names sources by ID and festival slug. It contains no address, page text, actor or free text.

## What counts as a live run

A live run is a claim of the importer (`RecipeAttemptPin`): scheduled checks, admin refreshes and early
observations. `preview`, `compare`, `shadow`, `shadow-program` and replays of stored captures have no claim, so they
are in no number of this report. Their requests are not measured. A due source whose selected recipe or catalogue data
cannot be used is stopped before the claim, so it appears only in `drift`.

## Definitions

A distribution has `count`, `sample`, `median`, `p90` and `max`. The sample is `empty`, `low` (fewer than 10 values)
or `sufficient`. Median, 90th percentile (nearest rank) and rates are null unless the sample is `sufficient`.
`null` always means unknown and never zero.

### Sources, fields and backlog (`current`)

| Value | Meaning and source |
| --- | --- |
| `sources.automated` | Enabled, with a selected recipe and a complete configuration. The field, conflict and drift values cover only these |
| `sources.manual` | Enabled, but the importer cannot claim it. Nobody checks it automatically, so it has no age or cost |
| `sources.disabled`, `sources.retired` | Switched off, or of an archived edition or refresh policy |
| `unknownScope` | Automated sources without a recorded source authority for the selected revision |
| `fieldGroups[].sources`, `.editions` | Sources whose reviewed scope contains the group, and their editions |
| `.lastVerified`, `.ageHours` | End of the newest run with accepted evidence for the group, and hours since then |
| `.neverVerified` | Sources in this scope without such a run within the retention |
| `reviews.pending`, `.stale` | Open reviews. `stale` ones have an expired capture or a newer run of the source and can no longer be accepted |
| `unresolvedConflicts` | Sources with a result rejected as `conflictingEvidence` and no verified run since |
| `drift` | Sources with failures in a row or the deprecated mark, and hours since the first failure in a row |
| `maintenance` | Open maintenance items and hours since their recorded start |

A run verifies a field under the rule of the [public source check](ingestion-health.md#public-source-checks), applied
to each stored field: exact edition, and accepted if it needed a review. A run with a failed optional step is no
public check, but the fields that it proved count here. Example: a run finds a new line-up, but its ticket page
fails. After the review `lineup` is new and `ticketStatus` keeps its age. `ticketLink` and `ticketStatus` are
separate groups, because a link proves no stock. `dates` has both dates, `lineup` also the headliners and `place` the
city and venue. An accepted linked admission without a ticket change stores no ticket evidence, so it refreshes only
`dates`.

`window.reviews` counts the reviews that were opened and decided in the window. `acceptanceRate` is accepted divided by
accepted plus rejected. Superseded results and runs that needed no review are not in it.

### Runs and cost (`window.revisions`)

One row covers the runs of one recipe revision of one source that were claimed in the window.

| Value | Unit and meaning |
| --- | --- |
| `outcomes` | Runs by result: `unchanged`, `published`, `reviewPending`, `partialReview` (an optional step failed), `reviewSettled`, `deferred`, `failed`, `error` (unexpected, or the input changed during the run), `unrecorded` (interrupted) |
| `verified` | Runs with at least one verified field. HTTP 200 alone is no success, and `unchanged` is no failure |
| `reasons` | Runs by the first cause of a failure, a failed optional step or a deferral |
| `limitReached` | Runs where this cause is a limit of the importer: origin budget, capture quota, time, size or program limit |
| `cost.requests` | Started requests, also those without an answer. A run never repeats a request |
| `cost.responseBytes` | Bytes of the bodies that were read, after decompression, also of rejected ones |
| `cost.runs`, `cost.recorded` | All runs, and those with a cost record. The sums cover only the recorded ones |
| `retries` | The part of `cost` from runs after a failed, partial or deferred run of the same source |
| `durationMs` | From the claim to the stored result. An interrupted run has none |

### Maintenance

An item starts with a recorded start, contains the audited changes and ends with the first verified run without a
failed step that was claimed after the last change. `elapsedHours` is calendar time from the start to this run, or to
the acceptance if the run needed a review. It is not working time. A source has one open item at a time.

| Start | Recorded by |
| --- | --- |
| Onboarding, `newSource` | `registerSource` |
| Repair, `parserFailed` | The automatic parser repair case |
| Any other work | An administrator with `recordMaintenance`, see below |

`completedBy` is `recipe`, `binding` (the selected revision also has a changed binding), `codeRelease` or `none` (the
failing source recovered by itself, or somebody closed the item). `revision` is the selected revision, or the verified
one if the recipe did not change. A selection without a recorded start becomes an item with `startedAt: null` and
`kind: null`. It counts in `unknownStart` and in no duration. The start is never estimated from commits. `pattern` is
the document structure of the binding: `singlePage`, `linkedPages`, `ticketPages` or `pageSequence`. A recipe with an
empty reviewed scope only watches a page, so an unchanged run verifies it.

Record what no other audit entry shows with `POST /api/admin/importer-recipes`:

```json
{
  "operation": "recordMaintenance",
  "sourceId": "<source ID>",
  "record": { "event": "started", "kind": "repair", "reason": "markupChanged" }
}
```

- `started` takes the `kind` `onboarding` or `repair` and a `reason`: `newSource`, `pageMoved`, `markupChanged`,
  `newFields`, `wrongData`, `accessBlocked` or `other`. Record it when the work begins.
- `codeRelease` takes the full `commit` of the running release, after the release that the source needed is live.
- `closed` ends an item that needs no change any more.

A request adds one audit entry and changes nothing else. Repeating it is harmless: a second start is ignored while the
item is open.

## Example

The test `the documented repair compares the cost and the effort of two revisions` in `tests/source-metrics.test.ts`
calculates these numbers:

| Event | Revision | Outcome | Requests | Bytes | Duration |
| --- | --- | --- | --- | --- | --- |
| 3 February 10:00 | 3 | `failed`, `http` | 1 | 0 | 2 s |
| 3 February 11:00 | 3 | `failed`, `deadline` | 3 | 40,000 | 60 s |
| 3 February 12:00 | | Repair started, `markupChanged` | | | |
| 4 February 09:00 | 4 | Revision 4 selected | | | |
| 4 February 10:00 | 4 | `unchanged`, line-up verified | 2 | 30,000 | 5 s |

- Revision 3 used 1 + 3 = 4 requests and 40,000 bytes in 2 runs. One run is a retry with 3 requests, and one run
  reached a limit. It verified nothing.
- Revision 4 used 2 requests and 30,000 bytes in 1 run, which is a retry too.
- The repair took 22.0 hours, from 12:00 to 10:00:05 on the next day, and needed a recipe change.
- Two runs are a `low` sample, so the median duration of revision 3 is null and its maximum is 60,000 ms.

## Baseline

Requests, bytes and reasons exist from the first run after this report was released. `costRecordedSince` shows the
earliest retained record. Older runs have `recorded: 0` and the sums null.

Outcome, verified fields and duration also exist for the pilot, because the worker stored these attempts since
9 December 2026 with the same definitions. Read them with the `from` and `to` of the example above. Two durations were
published during the migration:

| Pilot run | Outcome | Duration |
| --- | --- | --- |
| [Terms page, 9 December 2026](https://github.com/KirDE/loud-weekend/issues/881#issuecomment-7554664595) | Review | 493 ms |
| [Archive page, 12 December 2026](https://github.com/KirDE/loud-weekend/issues/881#issuecomment-7652476611) | Unchanged | 2,625 ms |

Two runs are no distribution. Failed runs of this time come from their audit entries, without `reasons`. Deferred runs
and runs that failed with an import event left no entry, so they are `unrecorded`. Attempts of the retired importer are
not comparable and are not in the report. Nobody recorded when the work on the migrated sources started, so their first
selections have an unknown start.

## Retention and limits

- `RecipeAttemptCost` has one small row for each live run. Every new row removes the rows older than 400 days. There
  is no separate cleanup job. Claims, attempts and audit entries keep their own
  [retention](ingestion-persistence.md).
- If the row cannot be stored, the run keeps its result and counts as a run without a cost record.
- The report never looks back more than 400 days. It reads at most the newest 50,000 runs and sets `complete: false`
  if there are more. It runs in one read-only transaction with a limit of 15 seconds for each statement.
- `outcomes`, `reasons` and `pattern` are fixed codes. Rows are limited to stored recipe revisions.

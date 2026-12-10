# Recipe migration inventory and observation semantics

This is a repository-side inventory of execution paths and a versioned observation
contract for [#885](https://github.com/KirDE/loud-weekend/issues/885). It is not a
production source roster, approval to migrate, or evidence that a source is live.
Use it to select fixtures before expanding the recipe operation set.

## Entry points and first dispositions

| Family | Current entry point and evidence boundary | Proposed disposition |
| --- | --- | --- |
| Scheduled edition ingestion and bounded operator invocation | [DB-due tick](../../scripts/db-due-tick.mjs) and [CLI](../../scripts/ingest-festivals.mjs). Due leases, attempts, audit, schedule and retry state belong to the existing runner. | Migrate fetching and interpretation per binding; retain the runner and leases. |
| Generic and edition-specific extraction | [Dispatcher](../../lib/ingestion/extract.ts), [HTML fallback](../../lib/ingestion/adapters/html-fallback.ts), [JSON-LD](../../lib/ingestion/adapters/json-ld.ts) and [official markup](../../lib/ingestion/adapters/official-markup.ts). A shared strategy label does not guarantee shared behavior. | Migrate only behaviors proven by paired captures and fixtures. Retain the legacy handler or mark blocked when a bounded operation is missing. |
| Manual, disabled, archived and deprecated bindings | [Source repository](../../lib/sources/repository.ts), [schema](../../prisma/schema.prisma) and manual-review branches in the dispatcher. Manual sources may be intentional controls rather than broken parsers. | Keep manual scope explicitly; no automatic enable, fetch or retirement. Retire only with documented disposition and approval. |
| Organizer, overview, venue, camping, arrival and admission | [Organizer registration](../../lib/sources/register-organizer-guidance.ts), [edition organizer](../../lib/ingestion/edition-organizer-collector.ts), [overview](../../lib/ingestion/overview-collector.ts), [venue](../../lib/ingestion/venue-collector.ts), [camping](../../lib/ingestion/camping-collector.ts) and [arrival](../../lib/ingestion/arrival-collector.ts). Some are separate bindings; others supply fields or proposals. | Migrate each supported evidence group independently. Preserve manual review and existing publication boundaries. |
| Ordinary-ticket stock and separate offer proposals | [Ticket supplements](../../lib/ingestion/ticket-supplements.ts), [Roskilde](../../scripts/collect-roskilde-stock.ts), [Tolminator](../../scripts/collect-tolminator-stock.ts), [offer store](../../lib/ingestion/ticket-offer-proposal-store.ts). Producer-specific transport, product proof and admin proposal state are not interchangeable with lineup extraction. | Migrate only after product-scoped evidence parity and transport approval. Retain independent producer/proposal paths until replaced. |
| Lifecycle, timetable and lineup-day proposals | [Lifecycle proposal store](../../lib/ingestion/edition-lifecycle-proposal-store.ts), [timetable import](../../scripts/import-timetable.mjs), [lineup-day import](../../scripts/import-lineup-days.mjs). State changes and schedule corrections have separate evidence and review. | Use the applicable proposal boundary; do not model withdrawals as absent lineup rows. Keep independent/manual paths unless explicitly in scope. |
| Repair, protected review and replay | [Parser repairs](../../lib/ingestion/parser-repairs.ts), [agent endpoint](../../app/api/ingestion/agent/route.ts), [review export](../../scripts/export-ingestion-review-queue.mjs), [publication](../../lib/catalog/publication.ts). Claims, latest pointers, canonical writes and notification intents have independent protections. | Keep existing ownership and publication gates. A replay has no writer; a revalidated candidate must go through existing review. |
| Source monitor and downstream providers | [Monitor](../../scripts/check-festival-sources.mjs), [runtime ownership](../runtime-ownership.md). Reachability is not evidence; notifications and playlist jobs are separate effects. | Keep outside the recipe interpreter. Health checks, replay and shadow work must not advance canonical or provider state. |

### Completing the binding ledger

Use an authorized read-only PostgreSQL snapshot for the deployed commit. Enumerate
all `FestivalSource` identities, not only enabled or due rows. For each binding,
record its stable source ID, edition ID/year (including unresolved links), enabled
and deprecated/archive state, strategy and parser key, cadence/refresh policy and
entry-point family. Record whether an approved fetch override, navigation rule or
header configuration exists without exporting header values, raw routes containing
secrets, captured bodies or private catalogue/account data. Keep detailed evidence
and operational state references in the protected ledger, never in the repository.

Reconcile the binding count against the snapshot, including disabled/manual rows.
Add independent producers and review-only entry points that do not have a
`FestivalSource` row, using their durable owner/binding identity rather than a
guessed URL join. For each row, record covered field groups, evidence and edition
checks, existing side effects, proposed disposition (migrate/manual/retire/blocked),
and the fixture or precise blocking dependency. Use only permitted evidence; an
unavailable or restricted source stays blocked and is not re-probed to fill a row.
A count-only health response, dated coverage report or Git parser list is not a
complete live ledger.

### Reconciled baseline and separate operator paths

The [read-only snapshot reconciliation](https://github.com/KirDE/loud-weekend/pull/895#issuecomment-7346950024)
at deployed commit `4e8aa500` counted 82 distinct `FestivalSource` identities:
70 enabled and 12 disabled. One disabled manual identity has no linked edition;
keep that absence explicit. This is a dated census, not a current roster or
field-level parity result. The per-binding artifact remains protected.

The table below expands the operator paths at the same baseline. These seven
entry points are not seven additional source bindings. Keep the existing
boundaries until the corresponding evidence and effect have verified parity.

| Operator entry point | Scope and effect to preserve | Disposition for phase 1 |
| --- | --- | --- |
| [Roskilde stock](../../scripts/collect-roskilde-stock.ts) and [Tolminator stock](../../scripts/collect-tolminator-stock.ts) (two commands) | Ordinary-admission product and exact reviewed route/target; audit only when explicitly requested. Empty and failed manual attempts must not enter primary roster health. | Retain manual audit; require product and failure-isolation parity before migration. |
| [Hellfest offers](../../scripts/collect-hellfest-offers.mjs) | Pending offers use the validated edition; preview does not open the database. | Retain pending-offer review; require product-scoped evidence parity. |
| [Rock Imperium offers](../../scripts/collect-rock-imperium-offers.ts) | Pending offers use the resolved registered source ID and exact edition, not a duplicate binding keyed by URL. | Retain pending-offer review; require source identity and product evidence parity. |
| [Rock en Seine hiatus](../../scripts/collect-rock-en-seine-hiatus.ts) | Exact-edition pending lifecycle proposal, not a lineup withdrawal. | Retain current review; require explicit cancellation/hiatus evidence. |
| [Timetable](../../scripts/import-timetable.mjs) and [lineup days](../../scripts/import-lineup-days.mjs) (two commands) | Reviewed documents; preview by default. Explicit application addresses distinct schedule and assignment records. | Retain reviewed imports; no implicit changes from lineup extraction. |

### Corroborated artist links

The offline single-document comparison can match an ordered current-edition announcement
against the artist links in its own section. The binding supplies the heading/date locators
and permitted link paths. The title, announcement and independent printed range establish
the edition together. Day-bearing accessible link names must agree with the dates and
weekday. Saved evidence includes the link, its original accessible label where present,
and the capture digest. Missing or conflicting links, dates or labels withhold the observed
lineup. This profile stays out of native registration until protected application and the
source's independent ticket effects have verified parity in #889.

## V1 semantics for the shared observation boundary

A scoped link interval recipe can use a rendered continuation marker to prove an
additive announcement. The recipe defines exact edition and date labels, the
section and link locators, the permitted artist path prefix, and the marker text.
Replay ties the heading, dates, marker and actual anchor locations to the same
direct, edition-scoped document. Hidden, foreign, conflicting or missing evidence
cannot support that announcement.

The protected partial-lineup planner treats repeated artists as membership
confirmations and keeps all existing positions. It appends reviewed additions in
source order. New names require exact linked billing evidence and a zero-owner
and zero-slug-collision result from the global identity index. Approval repeats
those checks in the publication transaction and records the actual canonical IDs
in the terminal receipt. Those first observations create name-only catalogue
records under the existing resolver. Follow notices remain scoped to linked
artist identities; the existing festival notification and playlist queues own
their normal effects.

- **Context:** carry stable source and edition identities, immutable binding and
  recipe references, and engine/contract versions. Preserve the expected edition
  as context, not proof. Each observation refers to the document or section that
  supplied its observed edition claim; mixed, absent or contradictory proof
  cannot establish a publishable observation.
- **Evidence:** retain capture identity, validated source route, observation time
  and step/field location. When needed for review, preserve bounded excerpts of
  approved public field values exactly, including whitespace, separately from
  normalized facts. Omit blank excerpts; do not copy document bodies or private
  source text into observations. An artist observation carries the unsplit
  billing and canonical identity or explicit unresolved/ambiguous status; it
  cannot create or merge an identity by extraction order. For the same whole
  billing (ignoring case, spacing and Unicode composition), conflicting resolved
  IDs or a mix of resolved and unresolved/ambiguous claims go to review together.
  The same review case includes claims for alternate billings linked by a
  resolved canonical ID, so ambiguity cannot release a competing withdrawal.
  Only edition-proven observations participate. An ambiguous identity requires
  distinct canonical candidate IDs; these IDs are not links. The comparison never
  assigns an ID, splits a billing or merges artists.
- **Assertions:** distinguish an additive announcement, a source-claimed roster
  snapshot and an explicit withdrawal. Unknown or absent fields have no clearing
  effect. A failed or truncated collection is not a negative claim. Model
  collection outcome separately from assertion scope and independently reviewed
  catalogue lineup completeness.
- **Edition dates:** a matching section year does not override an incompatible
  date interval. The whole competing date group stays in review. The domain
  December–January rollover rule still applies. Date intervals agree only when
  both endpoints and the named time zone agree. The pinned Node runtime resolves
  IANA aliases and case variants for comparison without changing the source values.
  Equal offsets do not imply equal zones. Recheck alias fixtures on runtime or
  time-zone data upgrades; historical parity comparisons must pin the runtime too.
- **Reconciliation:** retain competing observations for the reviewer unless a
  shared, explicit authority rule resolves them. Preserve coherent groups such as
  start/end/timezone, venue/address/coordinates and product/price/currency/on-sale
  state. Independent optional failures leave supported observations usable but do
  not refresh the failing field group. Required failure cannot certify a complete
  snapshot. Do not copy parts of incompatible groups into a new synthetic fact.
- **Stock:** a seller claim describes one explicitly identified ordinary-admission
  or ancillary product. Stock and offer details can come from independent
  captures and retain separate proof. Product identity alone is not an offer:
  emit offer details only when price or an on-sale timestamp was observed.
  Offer claims agree only when all share at least one fact and every stated
  price/currency pair and sale instant agrees. Prices compare exact minor-unit
  amounts (including equivalent signed zeros) in the same currency. A missing
  field is not a contradiction, but disjoint claims need review. Compare timestamps as exact
  instants and retain each claim with its original value and capture evidence.
  Conflicting stock stays in review without
  changing the price preview; contradictory admission scope holds all claims
  about that product for review. A sold-out product, missing capture, free
  admission or purchase link does not establish edition-wide stock.
- **Policy:** extraction never grants publication rights, approves destructive
  changes or creates downstream jobs. Apply the existing
  [review and lineage rules](../ingestion-agent-review.md) and
  [candidate policy](../../lib/ingestion/policy.ts) before proposing a canonical
  change. Source access and publication authority are separate.

The [strict v1 schema](../../lib/ingestion/recipe-observations.ts) and
[read-only reconciliation](../../lib/ingestion/recipe-reconciliation.ts) are
exercised by [normalized fixture cases](../../tests/recipe-observations.test.mjs).
The protected caller must supply pinned context and step outcomes from the engine,
not recipe assertions. A batch must declare at least one required step, so an
optional-only batch cannot claim complete required collection. Step IDs reference
durable capture metadata; access to
the stored route and content stays with the capture boundary. If multiple steps
read the same capture, the exact capture digest and acquisition timestamp must
agree. Contradictory observed year sets for the same capture, section and
edition locator hold all associated claims in review without affecting
independently proven sections. Validation checks
shape and capture references, not whether claimed locators really prove a value;
the interpreter must read edition proof and the corresponding value in the same
relevant section. A successful fetch does not itself produce a valid observation.

The preview groups agreeing claims without discarding evidence. Venue coordinates
compare numerically (including signed zero) without rounding or rewriting either
claim. Different or missing venue facts remain distinct. The preview does not merge
partial value groups or choose between competing claims, and it emits no clears
from omission. Even when all required steps were collected, a roster assertion
is review-only and is not a catalogue completeness conclusion. The current legacy
runner does not consume this contract yet; recipe integration and field-specific
publication decisions remain in the protected phase-1 path.

## Fixture matrix for implementation and migration

| Representative input | Required regression |
| --- | --- |
| Single HTML roster and equivalent JSON or JSON-LD | Same meaningful additions, edition-scoped evidence and unresolved identities, independent of parse order. |
| Eight-artist news announcement against a larger reviewed lineup | Retain earlier artists and billing. Do not infer completion or convert missing fields into clears. |
| Multistep organizer or paginated lineup | Bind each document to its observed edition, preserve discovery evidence; missing required page cannot certify completeness. |
| HTML lineup and linked JSON-LD capture | Keep both claims and distinct document hashes; a failed optional step does not erase the independent HTML claim. |
| Independent ticket producer with optional lineup/stock failure | Preserve verified unrelated fields; distinguish ordinary admission and ancillary products; do not refresh unsupported groups. |
| Archive/current collision, mixed editions or multiple artist matches | Reject incompatible claims or retain them for review; do not infer edition or identity from route configuration. |
| Conflicting HTML and JSON-LD values | Preserve both supported claims including non-date conflicts; never silently take the last match. |
| Explicit cancellation or claimed complete roster | Require current review for removals and billing; verified no-change replay produces no publication or provider work. |
| Unsupported/manual input or forbidden navigation | Explicit non-publishable outcome; no generic fallback, production retry change or downstream work. |


The paired HTML/JSON-LD fixture runs the current extractors against synthetic
documents and feeds their results into the preview with fixture-owned locators
and artist identity. This is a parity baseline, not a production adapter. The
integrated engine must emit claims from each authorized step rather than allow
its last field assignment to win. It must declare required/optional steps in the
pinned graph and record each outcome before reconciliation. Keep strict draft
replay separate until that integration supplies the step outcomes and
section-specific proof itself.

## Offline comparison reports

The [single-document catalogue runner](../../lib/ingestion/recipe-migration-case.ts)
is the first [#889](https://github.com/KirDE/loud-weekend/issues/889) comparison
lane. It passes identical saved HTML and its observation time to the legacy
dispatcher and sealed recipe replay. The report pins the source configuration,
edition, catalogue and artist baseline, replay clock, runtime, commits and recipe
pair. Use approved retained inputs and keep reports in the protected ledger; no
production reads, writes or network acquisition take place inside the runner.

Reports separate extraction from decisions and record which fields were observed.
For the lineup-only lane, supply the frozen roster, finality, selected linked
identity records and exact billing-to-identity review intent. The offline pilot
runs the same lineup planner as protected approval and distinguishes additions,
no changes and a blocked decision. Selected and roster identities must agree
with the same frozen artist index used by legacy evaluation. A dated-card
recipe can use roster-only proof for an already-announced ordinary member.
The frozen global index must prove unique billing ownership and retain the
artist's identity state. Additions still require reviewed linked identities.
The report lists raw labels and their exact canonical or alias owners on each
path. A missing or ambiguous owner remains an evidence gap even if the scoped
review planner can propose additions. This does not exercise authorization,
database locks, application or actual downstream effects. The fixtures are synthetic;
a report does not certify source-wide coverage or cutover readiness even with an
approved receipt for every measured difference. Discovery, multi-page legacy
transport and other inventory families still need paired cases.

A single-document lineup-card recipe with explicit interval evidence compares
both observed endpoints to the frozen edition dates before proposing a
protected lineup decision. The report retains coherent shifted dates as a
mismatch. A mixed bill or an unproven edition remains blocked without inventing
an interval. The comparison preserves the native legacy policy decision for
review and records why the scoped checks withhold eligibility. The protected
scoped reader accepts exactly the existing ordinary roster by default. A
recipe revision that opts into additive review can instead plan verified linked
artists appended after the retained roster. Supply the frozen order receipt
from the exact source's last accepted addition if the observed order differs
from catalogue order. The report identifies the proposed scoped recipe
policy. The legacy worker's per-source policy, and the actual publication,
queue and notification effects on both paths, require a transactional replay. The card interval scopes the announcement.
Roster completeness and date changes require their own evidence.

The [single-document ledger](../../lib/ingestion/recipe-migration-ledger.ts) ties
each report to an inventoried source and edition and lists unchanged, changed and
failure cases separately. Supply the expected digests from the approved retained
case and catalogue baseline independently of the replay payload. A missing case,
context or digest mismatch, unexpected decision, or unreconciled difference is
recorded as a blocker. Manual and unsupported lanes do not enter the runner.
When an official markup adapter has been retired, the ledger records
`legacyParserUnavailable` and leaves the historical comparison unavailable.
The ledger remains diagnostic; it does not authorize cutover.

The [organizer runner](../../lib/ingestion/recipe-migration-organizer.ts)
compares the registered terms parser with sealed recipe observations over the
same retained documents. Discovery remains useful for diagnosis, but the
configured entry and organizer evidence must each match the registered terms
URL for this binding. A direct organizer recipe can prove its own interval
with the [organizer interval reader](../ingestion-persistence.md#direct-organizer-interval-proof).
Both captured dates must match the frozen catalogue interval. A year-only
observation still blocks a positive migration decision.

The [linked admission comparison](../../lib/ingestion/recipe-migration-admission.ts)
starts with Reading's homepage binding. It tests the existing conditional fetch
and sealed recipe replay with the same in-memory responses and frozen edition.
Both documents must establish the same visible edition interval for a stock
plan. The captured ticket page supplies current weekend product evidence.
Reading and Leeds can use the same operations with independent binding, selector
and seller data. Their comparison records and eventual decisions remain separate.

The [Reading tests](../../tests/recipe-migration-admission.test.mjs) use the
retained [ticket-page fixture](../../tests/fixtures/reading-tickets-2027.html)
and a small fixture homepage for the link proof. The digest includes the
homepage evidence grade. Use an official homepage captured at an eligible time
for cutover evidence. The fixtures cover all four unchanged facts,
a change to sold out, dates only when the link is missing, a required child
HTTP failure, and competing or unproven evidence.

For the opted-in recipe, the comparison runs the protected application planner
and projects its durable notification intents after approval. It retains the
legacy request, change and review decisions even if the two lanes discover
different routes. Both project zero playlist jobs for admission. The protected
[linked admission profile](../ingestion-persistence.md#protected-linked-admission-observation)
can register and stage the worker's entry and conditional child evidence on
a disposable database. The report retains the same homepage dates for the
legacy and opted-in captures when the approved link is absent. Approval can
fill missing dates from that observation. Changing an existing date requires
matching home and child evidence plus explicit confirmation. A ticket-link
update requires the exact configured child and verified discovery. The ledger
retains that difference if legacy can read a changed child date without matching
homepage dates, or if the verified child does not repeat a link to itself.
It also retains any legacy sale notice suppressed by the protected policy
when an updated URL has no affirmative stock evidence.
Resolve the exact differences in #889 and verify the terminal receipts and
durable notifications before selecting the production binding.
The comparator does not fetch official or checkout pages, write an edition
or change a native retry.

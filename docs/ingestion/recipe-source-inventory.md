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

## V1 semantics for the shared observation boundary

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
with the same frozen artist index used by legacy evaluation. The report lists
raw labels and their exact canonical or alias owners on each path. A missing
or ambiguous owner remains an evidence gap even if the scoped review planner
can propose additions. This does not exercise authorization,
database locks, application or downstream proposals. The fixtures are synthetic;
a report does not certify source-wide coverage or cutover readiness even with an
approved receipt for every measured difference. Discovery, multi-page legacy
transport and other inventory families still need paired cases.

The [single-document ledger](../../lib/ingestion/recipe-migration-ledger.ts) ties
each report to an inventoried source and edition and lists unchanged, changed and
failure cases separately. Supply the expected digests from the approved retained
case and catalogue baseline independently of the replay payload. A missing case,
context or digest mismatch, unexpected decision, or unreconciled difference is
recorded as a blocker. Manual and unsupported lanes do not enter the runner.
The ledger remains diagnostic; it does not authorize cutover.

The [organizer discovery runner](../../lib/ingestion/recipe-migration-organizer.ts)
compares the registered direct terms parser with recipe link discovery over the
same retained document set. A direct terms observation does not make missing
discovery evidence equivalent. Equal organizer names do not erase differences
in edition proof, dates or document provenance. With an explicit review intent
it can exercise the shared organizer approval planner. A plan does not exercise
authorization, database fences, publication or downstream effects.

The [Nova Rock two-document diagnostic](../../lib/ingestion/recipe-migration-novarock.ts)
runs the scheduled legacy fetch and recipe acquisition against the same
two hash-pinned response bodies, without network access. The legacy fetch's
implicit ticket request makes this binding ineligible for the single-document
runner. The recipe must discover the exact ticket route from the saved lineup
and require it. The diagnostic uses bounded child chains in a unique section
and a unique visible standard-pass heading for edition proof; these extended
readers are not accepted in operational drafts. Transport failures are sealed
and replayed without unblocking collection. A missing discovery link is not
the same as an HTTP failure, and a collected ticket page is not proof of
stock. The source-specific offline observer requires explicit ordinary-pass
stock in the exact product card on the sealed ticket page. It compares only
ticket URL/status deltas against the same catalogue baseline, distinguishes
matched HTTP failures from missing evidence, and reports stricter recipe
rejections as differences. Fixture edits (including HTTP failure) are not
approved retained incidents.
On the unchanged saved HTML, the lineup heading is `Line-Up 2027`;
the tickets heading is `Tickets`, and `Festivalpass 2027` appears among
multiple product headings. Neither page has a JSON-LD script. The direct
ordinary reader attempts fail at edition evidence on each page independently.
The successful PostgreSQL fixture uses synthetic bare-year markers and does
not close this gap. Do not copy fixture markers into an operational recipe
or use a purchase target in place of product-scoped edition proof.

Billing comes from explicit card roles tied to
the replayed lineup labels; both paths use the same supplied identity index.
A label without a unique owner blocks the optional offline review plan.
That plan uses the existing protected support-only planner with a frozen
roster and explicit review selection; it will not reinterpret a new
headliner as support or override an existing reviewed role. It compares
additions only, not publication authority. These observations do not feed
operational claims; application and downstream effects remain unverified.

The [disposable PostgreSQL comparison](../../tests/novarock-migration-effects.e2e.test.mjs)
checks both inner catalogue writers on equivalent test baselines. Legacy
automatic publication refuses the review-required result, and the extended
recipe cannot be registered. After explicit fixture-only review, both inner
writers add the same artist and record the same artist-added event and
lineup document URL/time without queuing a provider refresh. Only legacy
writes ticket facts and their provenance; roster positions and publication
fields also differ. The legacy ticket publisher needs independently verified
edition- and product-scoped evidence; a lineup decision, a purchase link and
the separate ticket-offer proposal decision cannot supply that approval.
The offline ticket preview now projects a reconciled ordinary-admission
stock claim keyed to the exact sealed ticket response and its product/offer
and edition locations. It emits no stock claim for ambiguous, hidden,
wrong-edition or failed collection evidence, and never feeds the operational
lineup review. A supported observation is not a protected ticket approval
or end-to-end migration parity. The fixture preview exposes a separate
ticket-review target. An exact match covers the same manifest, capture,
source/edition, baseline and digest of the candidate claim and deltas.
Changed evidence invalidates the intent even if it gives the same answer.
Matching the fixture target, including an unchanged baseline, grants no
live approval and creates no audit or publication.

A separate disposable test passes a matching ticket fixture intent to a
ticket-only catalogue operation. It locks the exact current edition and
checks both persisted ticket fields before applying the shared catalogue
diff. Only actual changes produce provenance, an updated source clock and
a publication. Rollback restores the original snapshot; a stale baseline
is refused even if the requested values are already present, and a fresh
no-op adds no effects. The caller must still verify sealed stock proof and
own the approval and replay receipt. No recipe approval endpoint calls
this operation yet.

The protected completed-candidate test also pins the input boundary: the
current operational draft schema has only lineup and organizer readers.
Even if the sealed page contains an ordinary-pass heading, stock text and
a purchase link, the lineup candidate exposes no stock observation and
the strict lineup intent rejects injected ticket fields. A future ticket
reader must derive the product, edition and explicit stock assertion from
the same collected document, retain their locators, and leave unsupported
or contradictory evidence out of the ticket decision. It must not infer
stock from an arbitrary text field or enable the offline HTML extensions.

The [two-document diagnostic ledger](../../lib/ingestion/recipe-migration-ledger.ts)
pins changed, unchanged and required HTTP failure fixtures to exact response
receipts, frozen baseline, implementation commits and recipe pair. It reports
extraction, decisions and measured catalogue effects separately. A measured
effect receipt only joins the same comparison scope. Even if every measured
difference has a disposition, this fixture lane cannot admit a pilot.

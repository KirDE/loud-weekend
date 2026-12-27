# Recipe observations

How a line-up review describes what a source says, and how those claims are compared. The importer builds the
observations from the checked output of a stored program. Programs that return a complete candidate follow the
[persistence guide](../ingestion-persistence.md#executable-recipes-returning-an-ingestion-candidate) instead.

## Semantics

A line-up program can use a rendered continuation marker to prove an
additive announcement. The approved scope pins the permitted artist path prefix and the marker text. The
program returns the edition and date labels and the section and link locators.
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
is review-only and is not a catalogue completeness conclusion.

## Required regression cases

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

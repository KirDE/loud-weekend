# Ticket availability

Ticket states describe verified source observations, not the presence of a link:

| Catalogue state | UI meaning | Offer availability |
| --- | --- | --- |
| `available` | Tickets available | InStock |
| `low` | Few tickets left | LimitedAvailability |
| `not_on_sale` | Sales have not started | Omitted |
| `sold_out` | Explicit verified sellout | SoldOut |
| `sales_ended` | Sales have ended | Omitted |
| `unavailable` | Legacy/unspecified unavailability | Omitted |
| `unknown` | Availability not verified | Omitted |

An official ticket URL is required to emit any Offer or match the actionable-ticket
filter. A known low-stock observation remains visible even without a usable link.
Legacy UNAVAILABLE database rows are **not** migrated to SOLD_OUT. In particular,
source failures, absent URLs and ambiguous parser output must not manufacture a
sellout. The reviewed ingestion contract and transactional publisher accept
explicit states with the existing evidence and publication gates. No on-sale timestamp is inferred from a state.

The enum migration is additive. Apply it before deploying the new application;
old application versions can ignore new enum members, but do not remove enum
members on rollback or rewrite historical evidence.

Regression coverage: `tests/tickets.test.mjs` (EN/DE/RU rendering, filters and JSON-LD)
and the ticket publication case in `tests/catalog-publication.e2e.test.ts` against
a guarded, disposable local database. No production provider calls are required.

## Reviewed ticket categories

An edition can have up to 20 ticket categories (full, standard and day passes, camping, VIP) with their own
state and price. They are stored as immutable snapshots bound to the edition, source, observation time and a
digest. No collector creates new snapshots. Stored ones stay readable and can still be decided in the admin
console (`/api/admin/ticket-offers/`):

- A signed-in editor or administrator decides. The decision names the exact snapshot and digest, and only the latest
  snapshot of the current edition from the last 24 hours can receive a first decision.
- The festival page shows the last approved snapshot with its source and observation time. It disappears
  24 hours after its observation. A damaged record is an error, not an empty list.
- An unknown price or fee stays unknown. An observed price does not prove stock, and the categories never
  set the ticket status of the edition or an Offer in the structured data.
- A price keeps the currency of the source. [`lib/domain/currency.ts`](../lib/domain/currency.ts) owns the
  accepted ISO 4217 codes and their decimal places. The trip budget offers a full-pass price only in a currency
  that a budget can use, and never converts it.
- The page shows the number of days only when the source states it, and the source's own name when several
  categories have the same kind.
- A category is `available` only when the snapshot quotes the words of its evidence that put this category on
  ordinary sale. A price, a purchase link or a resale page is no such statement.
- An official resale link in a snapshot is information only. It proves no resale offer, price or stock.

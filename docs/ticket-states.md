# Ticket availability

Ticket states describe verified source observations, not the presence of a link:

| Catalogue state | UI meaning | "Tickets available" filter |
| --- | --- | --- |
| `available` | Tickets available | Yes |
| `low` | Few tickets left | Yes |
| `not_on_sale` | Sales have not started | No |
| `sold_out` | Festival pass sold out | No |
| `day_tickets_only` | Festival pass sold out, day tickets on sale | No |
| `sales_ended` | Sales have ended | No |
| `unavailable` | Legacy/unspecified unavailability: no ticket sale confirmed | No |
| `unknown` | Availability not verified | No |

The ticket link is the main action of a festival page only for `available`, `low` and `day_tickets_only`.
[Free admission](ingestion/free-admission.md) has its own state. The filter also requires an official
ticket URL. The structured data contains no Offer for any state. A known low-stock observation remains
visible even without a usable link.

## Sold-out festival pass

`sold_out` describes the ordinary festival pass, not every ticket of the organizer. Both sold-out states
link to the official ticket page or, without one, to the festival website.

`day_tickets_only` needs official evidence for the pass sellout and for the current sale of day tickets.
A stored program reports it with an excerpt that quotes both statements. Day tickets alone never prove
`available`, and a sold-out pass alone stays `sold_out`.

The public state needs an observation of `day_tickets_only` from the last four days, so its source needs
the refresh policy `every_3_days` or `daily`. Without such an observation, visitors see the `sold_out`
text, and the stored state does not change. After a failed or withheld check, the text about day tickets
therefore stays until the last observation is four days old. The rule is in
`lib/catalog/day-ticket-evidence.ts`.

For an enabled weekly source, use [`changeSourceCadence`](ingestion-persistence.md#administrator-recipe-api)
with `expectedRefreshPolicy: "weekly"` and `refreshPolicy: "every_3_days"` or `"daily"`. Keep the source
enabled and its recipe selected. Changing the interval alone does not renew the evidence.

Do not keep a second ticket source for the edition that reports only the pass sellout. The two sources
would replace each other's state, and every replacement adds an entry to the published history.

## Changing states

Legacy UNAVAILABLE database rows are **not** migrated to SOLD_OUT. In particular,
source failures, absent URLs and ambiguous parser output must not manufacture a
sellout. The reviewed ingestion contract and transactional publisher accept
explicit states with the existing evidence and publication gates. No on-sale timestamp is inferred from a state.

The enum migration is additive. Apply it before deploying the new application.
An older application ignores a new enum member only while no row contains it: a
row with an unknown state makes the whole catalogue unreadable. Let a stored
program report a new state only after the release that knows it is verified.
Before a rollback behind that release, change such rows to a known state with a
reviewed admin edit, for example `day_tickets_only` to `sold_out`. Do not remove
enum members on rollback or rewrite historical evidence.

Regression coverage: `tests/tickets.test.mjs` (EN/DE/RU rendering, filters and JSON-LD)
and the ticket publication cases in `tests/catalog-publication.e2e.test.ts` against
a guarded, disposable local database. No production provider calls are required.

## Find a sold-out notice against an offer

A ticket page can keep its price and its buy button after the last ticket. The recipe then goes on reporting
`available`. [`find-sold-out-notices.ts`](../scripts/find-sold-out-notices.ts) searches the last stored pages of every
edition with tickets on sale for a sentence that seems to call the whole festival sold out, in 13 languages:

```bash
maintain scripts/find-sold-out-notices.ts
```

It only prints the sentences with their pages, and it changes nothing. The
[import agent](import-conflict-agent.md#remove-the-cause-of-a-case) runs it once a week and reads each sentence on its
page. Most of them are about one ticket type or an earlier year. If one is true, the agent corrects the recipe, so that
it reads the new state. `withoutPages` lists the sources without a stored page. Text in pictures is not found.

## Reviewed ticket categories

An edition can have up to 20 ticket categories (full, standard and day passes, camping, VIP) with their own
state and price. They are stored as immutable snapshots bound to the edition, source, observation time and a
digest. A recipe supplies them as the
[reviewed edition fact `ticketCategories`](verified-camping-facts.md#ticket-categories). Its approval stores the
approved snapshot. A snapshot without a decision comes from an earlier collector and can still be decided in the
admin console (`/api/admin/ticket-offers/`):

- There, a signed-in editor or administrator decides. The decision names the exact snapshot and digest, and only the latest
  snapshot of the current edition from the last 24 hours can receive a first decision.
- The festival page shows the last approved snapshot with its source and observation time. It disappears
  48 hours after its observation, so one missed daily check does not remove it, at the latest five minutes later because pages
  [reuse the catalogue read](performance/catalogue-mobile.md#reuse-between-requests). A damaged record is an
  error, not an empty list.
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

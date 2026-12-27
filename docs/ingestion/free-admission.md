# Free, unticketed admission

`ticketStatus: free` / database `FREE` describes ordinary festival admission that
explicitly requires **no ticket**. It is not a stock signal, a complimentary ticket,
a free child tariff, a campsite offer, or a prediction about capacity.

A stored program that reports `free` needs current-edition, official evidence that
ordinary admission needs no ticket. This has to be on the entry page of the source, and the program
returns no `ticketsUrl` with it. The publisher checks that evidence again.
Unknown/missing/blocked responses must preserve last-good data, never imply free
admission. No historic festival copy may silently establish next year's policy.

- EN/DE/RU detail and comparison views say free admission / no ticket needed and link to the
  festival's official information, never an ancillary `ticketsUrl`.
- The existing **tickets available** filter remains paid-ticket inventory only.
  Free events remain in the default catalogue; they do not claim available stock.
- Schema.org exposes `isAccessibleForFree: true`, with no `Offer`, price,
  `InStock` or `SoldOut` assertion.
- Neither a free-admission status change nor a camping/info URL change for a free
  event generates an on-sale/sold-out notification. Artist notifications remain.

## Acceptance

`tickets.test.mjs` renders EN/DE/RU detail and comparison ticket cells and verifies
CTA destinations (including absent URLs and camping extras), every paid/unknown
status, filtering and structured data;
`notification-pipeline.test.mjs` protects combined status/URL changes. The canonical
`catalog-publication.e2e.test.ts` suite covers persisted ingestion evidence, public
readback, idempotent replay, absence of provider jobs and transactional rollback
when another writer changes the status. The reviewed admin-state roundtrip also
includes `free`.

# Rock Imperium listed-price review

The organizer's current homepage must link to the current edition's official seller category,
which must uniquely identify the standard admission pass. Only that product's visible price
is read; its numeric price attribute must agree. Add-ons, refund protection, related cards and
unverified checkout fees are not added to the price. This observation does not establish
inventory, sale timing, a festival-wide cheapest ticket, checkout total or organizer identity.

Run `node scripts/collect-rock-imperium-offers.ts --year=YYYY` for a no-database preview.
The explicit `--stage-pending --edition-id=ID` option requires an existing matching current
edition and its unique enabled official source. Staging never approves a proposal, edits
the source, changes global availability, or queues notifications or playlist generation.

Use the existing admin ticket category review for the exact snapshot. An approved listing
can appear in the ticket categories panel with source, observation time and unknown fees;
it expires on the existing freshness policy. This kind of observed price cannot populate
a priced Google Event Offer. No migrations or automatic source scheduling are needed.

## Organizer lineup announcement

The same edition-scoped homepage can link to the organizer's Spanish news card for the
closing lineup announcement. The ingestion fetch verifies the article's origin and identity
and extracts only participants named in its text. The announcement title is not proof that
its text contains the entire lineup or a day-by-day timetable. Additions go to protected
review without replacing existing artists, billing, or completeness. The article is not
evidence for the ticket-offer collector.

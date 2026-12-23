# Ordinary admission ticket observations

Pinkpop and Eurockéennes have organizer ticket pages with independently readable ordinary admission controls.
The ingest worker uses the existing bounded ticket supplement flow. The parser requires current organizer
edition dates and checks the secondary page before recording ticket status and source evidence.

For Eurockéennes, the canonical `/billetterie/` page must match the organizer's exact date range.
The current edition section must contain a single visible ordinary `4 JOURS` card with a euro price
and an active organizer checkout link. The evidence records the displayed price and link from that
card. The public checkout remains `/achat/`.

- `available` requires the `disponible` card and its `Disponible` label.
- `low` requires the `bientotepuise` card. The same checkout link must contain
  `#blocdispomin > span.spanepui` reading “Bientôt épuisé” and an active
  `#blocdispo.lesderniersbill` reading “Je réserve”. Only that exact badge is exempt from
  the negative text check. A separate sellout or conflicting status still requires review.

Other passes, the embedded checkout widget and commented-out cards cannot supply missing evidence.
The offline cases in `tests/remaining-ticket-stock.test.mjs` cover both states and rejection paths.

These checks do not infer overall sellout or remaining capacity from limited-price language, auxiliary
products, or the absence of a purchase control. Ambiguous or missing evidence requires review.

This change does not enable new stock sources for Jera On Air, 2000trees, or Resurrection Fest.
A Jera product needs an organizer-linked seller collection and ordinary weekend product. 2000trees needs an
organizer-linked current shop and corroborated ordinary checkout. Resurrection needs an organizer-linked public
sale route and corroborating namespace and ordinary product evidence. Existing catalogue behavior is unchanged
for those sources.

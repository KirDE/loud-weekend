# Reviewed facts of an edition: camping, arrival, venue, overview and tickets

The site reads reviewed camping and arrival guidance, the venue point, the overview and the announced
ticket sale start from the matching festival edition in PostgreSQL. It does not ship them with the application or reuse them across years.

A selected recipe stages a review-only observation. Publication needs the signed decision described in
[Camping and arrival guidance](openclaw-lineup-review.md#camping-guidance). It checks the current edition,
location, source and observation age again. The transaction updates only the evidenced facts and records the
provenance and approval. Replaying the same approval does not create another publication.

A later check that finds exactly the approved facts on the same page needs no new decision. It moves their check
date only and creates no publication. Any difference in the facts, the page address, the place or the organizer
waits for a decision again. An older check cannot replace a newer one.

## Executable recipes

For an existing direct manual source, approve the exact parser and a separate
verifier with the stored source authority. Use `directEntry`, one field and
exactly `manualReview` and `publication` as effects. The field is `camping`,
`arrival`, `venue`, `overview`, `saleStart` or
`ticketCategories`. Select `profile: "candidate"`, the same field as the only entry of
`allowedFields` and `evidenceAuthority.<field>` containing the verifier `sha256`,
`editionId`, `city`, `countryCode` and `organizerHost`. Use the version 5
catalogue baseline. The source must match the current edition and the approved
place and organizer. A recipe that is approved for one field cannot supply another.

Both programs receive the same single direct HTML capture. The parser returns
`{candidate: {status: "parsed", facts}}`. The independent verifier checks the
visible edition and conditions and returns `{status: "parsed", editionYear, facts}`.
The facts must match in full, including order and all three locales. A withheld
report or a disagreement follows the native parser failure and retry path.
A protected parser repair retains the verifier and the approved scope.

The worker supplies the source URL, digest, observed time and identity from the
sealed capture and selection.

An arrival fact has a `kind` (`venue`, `station`, `shuttle`, `railShuttle`, `parking` or
`camper`) and a `description` in all three locales. Every fact comes from the one organizer page of
the source. A kind without evidence has no row, and the page leaves it out.

- `venue`: only the place or address that the organizer names, without dates,
  directions or other text. Do not derive it from the festival city. The English
  description is the public map search and the destination of the directions link
  while the edition has no reviewed venue point.
- `shuttle`, `railShuttle` and `parking`: the heading on the page only names the kind. The
  description states the price or condition, or that the organizer names no price.

The field `venue` supplies the venue point: exactly one fact with the `name`, `latitude` and
`longitude` of the festival site in decimal degrees. All three must come from the organizer page.
Convert degrees, minutes and seconds in both programs. Do not geocode an address and do not use the
city coordinates of the catalogue. Withhold the result if the page states no coordinates. The approved
point replaces the approximate city point on the map and adds coordinates to the MusicEvent data.

The field `overview` supplies the text of "About this festival": exactly one fact with a `summary` in all
three locales. Say in two to four plain sentences what the visitor can expect: the kind of music, the site,
the stages, the length or what sets the festival apart. Each statement needs its own evidence on the page, and
the verifier checks each one. Leave out advertising, comparisons with other festivals and anything that only
applies to an earlier year. Do not repeat the dates, the city or the line-up, which the page already shows.

The field `saleStart` supplies the announced start of the general ticket sale: exactly one fact with the day
`opensOn` (`YYYY-MM-DD`) and, if the organizer names a time, `opensAt` as `HH:MM` in the festival's own time
zone. The page must name day, month and year. A presale, a waiting list or the sale of a single category is no
general sale. The pages show the date only while the ticket state is `not_on_sale` and the day has not passed.
The fact never changes the ticket state.

## Ticket categories

The field `ticketCategories` supplies 1 to 20 categories from the organizer's own ticket page. Read such a
source daily, because the page shows approved categories for 48 hours after the last check. Each fact has:

- `key`: a short stable name within the kind, for example `friday`. It must not depend on the order or the price.
- `kind`: `full_pass`, `standard_pass`, `day_pass`, `camping` or `vip`. Leave out parking, lockers, merchandise
  and other extras.
- `label`: the source's own name of the category.
- `status`: `sold_out` or `not_on_sale` only when the page says so for this category. `available` needs
  `stockText`, the words in the excerpt that put it on ordinary sale. A price or a purchase link proves no
  stock, so the status is `unknown` otherwise.
- `price` (optional): `amountMinor` in the smallest unit and `currency` as the page states it. Without a clear
  price, leave it out. A crossed-out or later price is not the current one. Add `fees: "included"` only when the
  page says that the price contains the ticket or service fees.
- `days` (optional): the length of a pass that the page states. A day pass has none.
- `saleDateText` (optional) and `excerpt`: the words of the page. Keep the excerpt short and free of text that
  changes with each visit, because every difference needs a new decision.

[Ticket states](ticket-states.md#reviewed-ticket-categories) describes how the site shows the categories. They
never change the ticket status of the edition.

## Directions from the saved discovery origin

Festival planning links to Google Maps directions only when the edition has a
reviewed venue point or approved venue address. Discovery/city coordinates are
not a venue fallback. The link uses the device's saved discovery origin after
planner hydration, is not prefetched or embedded, and shares the coordinates
only when the visitor follows it. No road distance or journey time is guessed.
Unpublished venues and paused editions do not get a directions link. Existing
OpenStreetMap city search remains explicitly labelled as a city fallback.

## Amenity kinds and qualified observations (#464)

Reviewed descriptions can separately represent electricity, showers, toilets,
lockers, drinking water, cashless payment, re-entry, age/supervision rules,
campsite schedules and additional caveats. They use the same exact-edition
source/check date, persisted candidate fingerprint, protected approval, atomic
publication/audit and no-op replay as existing camping fields. Descriptions are
localized in EN/DE/RU and retain their location and conditions; a field is not an
inferred yes/no flag. Unmentioned fields have no new row and stay unknown. The
reader does not invent missing facts; comparisons use the same validated rows.
A partial update does not erase other previously reviewed fields.

A program keeps the scope of each statement. Running water does not establish drinking-water availability.
Electricity for motorhome pitches does not establish power for ordinary tents, and medical-only power is not
a general campsite amenity. Restrictions and conditions belong into the description or its caveats. A
statement the program does not recognize is withheld for review.

Support for a field kind is not proof that an organizer supplies it.
Do not roll back to a release that cannot decode an approved field kind.

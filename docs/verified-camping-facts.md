# Organizer camping guidance

The site reads reviewed camping guidance from the matching festival edition in PostgreSQL. It does not
ship guidance with the application or reuse it across years.

A selected camping recipe stages a review-only observation. Publication needs the signed decision described
in [Camping guidance](openclaw-lineup-review.md#camping-guidance). It checks the current edition, location,
source and observation age again. The transaction updates only the evidenced camping fields and records the
provenance and approval. Replaying the same approval does not create another publication.

## Executable recipes

For an existing direct manual source, approve the exact parser and a separate
verifier with the stored source authority. Use `directEntry`, the sole field
`camping` and exactly `manualReview` and `publication` as effects. Select
`profile: "candidate"`, `allowedFields: ["camping"]` and
`evidenceAuthority.camping` containing the verifier `sha256`, `editionId`,
`city`, `countryCode` and `organizerHost`. Use the version 5 catalogue baseline.
The source must match the current edition and the approved place and organizer.

Both programs receive the same single direct HTML capture. The parser returns
`{candidate: {status: "parsed", facts}}`. The independent verifier checks the
visible edition and conditions and returns `{status: "parsed", editionYear, facts}`.
The facts must match in full, including order and all three locales. A withheld
report or a disagreement follows the native parser failure and retry path.
A protected parser repair retains the verifier and the approved scope.

The worker supplies the source URL, digest, observed time and identity from the
sealed capture and selection.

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

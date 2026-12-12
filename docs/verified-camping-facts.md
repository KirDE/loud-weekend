# Organizer camping guidance

The site reads reviewed camping guidance from the matching festival edition in PostgreSQL. It does not
ship guidance with the application or reuse it across years.

The leased due-source worker recognizes the exact Alcatraz and Wacken camping URLs and the Graspop accessibility URL
configured for an edition with the `manual_review` strategy. It stores a review-only candidate and the organizer response
digest. The protected importer exposes the candidate and its `campingFingerprint`. To publish, claim
the issue and submit an `apply` decision whose `camping` field equals that fingerprint, using the
current snapshot and lease token. Do not submit editable guidance facts or caller-supplied evidence.

Publication checks the current edition, location, source and observation age again. The transaction
updates only the evidenced camping fields and records the provenance and approval. Replaying the same
approval does not create another publication. This change does not register or enable any source.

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
sealed capture and selection. It stages the existing review-only observation.
Use [the signed candidate decision](openclaw-lineup-review.md#camping-guidance)
for recipe observations. The original issue flow applies to legacy attempts.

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
A partial update does not erase other previously reviewed fields. A complete
Alcatraz observation always replaces its caveats with the currently evidenced
conditions, including the required separate camper ticket. If prices, distances
or motorhome sold-out wording disappear from a recognized complete observation,
they disappear from the reviewed caveats too. Their absence does not establish
availability or an absence of restrictions; unrelated fields remain untouched.

The current Alcatraz adapter corroborates its edition-specific schedule and
explicit motorhome/24-hour sanitary statements before proposing separate
motorhome electricity, showers, toilets and published opening/closing schedule.
The electricity description retains the observed voltage/amperage in every
locale; a changed recognized rating is carried through, not replaced by a fixed
number. The whole motorhome paragraph must match a recognized structure;
additional sentences or paragraphs are withheld for review, not filtered through
a keyword blocklist. Recognized pitch dimensions/prices and motorhome-only
sold-out status are retained as localized caveats. Sanitary statements also use
a whole-statement grammar and require the entire visible sanitary card body to
contain only that statement. Separate restriction paragraphs or text nodes are
withheld; hidden content is not treated as visible organizer evidence. Recognized
distance and edition-specific extra-shower
information is retained in caveats. Unrecognized rating formats
are withheld for review.
The Graspop adapter can propose accessible showers/toilets specifically in the
Inter campsite, with its application/wristband conditions. Running water never
establishes drinking-water availability. Electricity for motorhome pitches does
not establish power for ordinary tents, and medical-only power is not a general
campsite amenity. Lockers, cashless, re-entry and age rules are not manufactured
when these particular sources do not supply recognized evidence.

The additive migration only extends EditionCampingField; no existing fact is
rewritten and no source is enabled. Do not approve new-field observations until
the deployed application, provider worker and generated Prisma client all use
the reviewed schema. Missing/changed source text remains review-only or
unavailable; synthetic fixtures never enter production. Support for a field kind
is not proof that an organizer supplies it or that a production observation has
been approved.

After new-kind facts have been approved, do not roll back to a generated client
that cannot decode those enum values. Retain the additive enum and reviewed
rows; disable new extraction/rendering with a reviewed roll-forward if needed.
This PR provides no destructive enum rollback or automatic fact deletion.

# Festival editions on hiatus

An organizer can announce that an edition does not take place without cancelling the festival.
The announcement is stored as an immutable snapshot with its edition, source, observation time and digest.

## Collection

A stored recipe can propose a pause of its own edition. Select it as a
[notice without catalogue changes](../ingestion-persistence.md#executable-recipes-returning-an-ingestion-candidate)
with `storedVerification.proposePause`. Without this setting a recipe cannot propose anything.
The source must be the official address of the festival.

The parser adds `pause` to its candidate with `announcedReturnYear` and `alternativeEvent`. Unknown values are null.
The verifier returns the same two values and `mentions`: up to four further sentences of the announcement,
each with its `selector` and exact `text`. The notice and these sentences become the stored excerpt.
The proposal takes its address and time from the capture. The host refuses the page if

- the two programs disagree or a sentence is hidden, repeated or missing;
- other visible text in `main` names the edition year, for example a ticket sale;
- a year after the paused edition appears that is not the announced return, or no sentence names the return year;
- the page is an archived one or speaks about another edition.

The programs must reject contradictions that name no year. A refused page is a parser failure with the usual repair.
An accepted one waits for the review below. The host never decides or publishes it.

A repeated observation adds nothing while the announcement is decided or still fresh enough for a decision.
An undecided announcement is recorded again after it expired. A changed text or return year is a new proposal.

## Official address and slug

Every catalogue read checks that a snapshot of the current edition still names the slug and the official address of
its festival. The official address therefore cannot change while the current edition has a snapshot, decided or not.
A draft with another address is not saved. The approval of an earlier draft publishes nothing, and the change stays
pending. Both answer 409 with the code `pause_proposal_conflict`, and the admin console names the reason.
All other fields can change, and snapshots of archived editions do not matter.
A festival that really moves its website during a pause needs a decision by the owner.

No code changes a slug. Do not change it in the database while the current edition has a snapshot:
neither the public catalogue nor the admin console would load.

## Review

The admin console lists current editions with stored snapshots (`/api/admin/edition-lifecycle/`).
A decision needs a signed-in editor or administrator and names the exact latest snapshot. The decision and its audit
entry commit together. A newer pending or rejected snapshot neither inherits an approval nor removes the
last approved notice. A new decision needs a fresh observation. An approved notice does not expire.

## Display

- The public notice has eight fields: `festivalSlug`, `editionYear`, `lifecycle`, `announcedReturnYear`,
  `alternativeEvent`, `sourceUrl`, `observedAt` and `approvedAt`. Unknown values stay null.
- An approved hiatus hides purchase links, the announced roster, old dates, calendar exports and the
  MusicEvent data. Filters and the offline schedule leave the edition out. The festival list orders it like an
  edition without a date. EN, DE and RU show the pause with its source and observation time.
- Stored dates, tickets and lineup do not change. Preferences and archived editions stay as they are.
- A return year or an alternative event creates no edition, date, offer or cancellation notice.
- Missing, pending or rejected evidence never means that an edition is active or paused. A damaged record
  is an error, not old data.

No layer may branch on a festival, year or source.

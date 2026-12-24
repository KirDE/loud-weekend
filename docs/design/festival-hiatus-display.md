# Festival editions on hiatus

An organizer can announce that an edition does not take place without cancelling the festival.
The announcement is stored as an immutable snapshot with its edition, source, observation time and digest.
No collector creates new snapshots. Stored ones stay readable and can still be decided.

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

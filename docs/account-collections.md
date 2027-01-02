# Account collections and Spotify imports

Collections document schemaVersion 1 has two independent namespaces: playlistFestivals (local festival selection) and spotify (nullable last successful import with syncedAt and playlist records). Known legacy selection-only, provider-only and combined shapes are migrated on read/write without inventing timestamps or deleting a known namespace. Unknown/incomplete shapes fail closed.

Ordinary device PUT owns selection only; provider import metadata from a client is never authoritative. Server keeps the currently persisted provider namespace while applying the selection under the expected revision. Merge UI unions local/account selections and retains remote imports; choosing account data restores only planner fields, never serializes provider collections into local planner storage.

Saved filters cannot be joined. A merge from a device with default filters keeps the account's filters and loads
them on the device. If the account has filters that this browser has never
[loaded or saved](development-workflow.md#exact-edition-navigation) and the device has its own, the merge joins
everything else and then asks with the conflict dialog.

Import POST requires the initiating account ID in `X-Sync-Account` and the expected collections
revision. A mismatch with the cookie-authenticated account is rejected before connecting to Spotify.
The panel aborts old account operations on sign-out or a new login and ignores their late
acknowledgements. This is a client state guard, not rollback of already accepted work. UI first saves the selection of the device, then imports against that returned revision. This save sends the festivals and artist exclusions of the device, including removals, and keeps those of the account that this browser has never loaded or saved, for example after a local reset. The conflict dialog opens when another device has saved since the page loaded the account data. Import reads provider pages without writes, validates pagination identity/shape and the bounded full list, and commits only under compare-and-swap of the original document revision. Document publication and connection lastSyncedAt commit together. Concurrent writes return 409; provider/schema/pagination failures retain previous import/time. No background tasks or provider playlist writes are added.

The track count comes from Spotify's `items.total`, or from the older `tracks.total`. A playlist without
either is saved with an unknown (`null`) count, and the panel shows no number for it. Missing cover images
are accepted. Every request of the connection, token refresh and import has a ten-second deadline.
A connection callback that meets a network error, a late or an incomplete reply stores nothing. It returns
with `?spotify=failed` to the planner page that started the connection, the plan or the playlist page, or answers
502 when it did not start in the planner.
An import without a Spotify connection, or with one that Spotify no longer accepts, answers 409 with the code
`spotify_connection_required`. Only then does the panel advise to connect Spotify. After any other failed import
it advises to try again later.

Saved imported playlist names, safe provider links, counts and server-recorded last-successful-import time are rendered in EN/DE/RU. There is no client-side just-synced timestamp. Existing conflicts remain user-visible; import conflicts require reload/retry rather than silently overwriting another device.

Verification: collections.test.mjs covers legacy migration/namespace rules; spotify-account.e2e.test.mjs calls the real routes on a disposable PostgreSQL: connection, import pages, later selection changes, provider/schema/pagination failures, concurrent import vs selection and first-write races. spotify-provider-replies.test.mjs runs the callback and import routes against current, legacy, incomplete, failed and late provider replies. account-collections.spec.mjs drives the real account panel with synthetic HTTP fixtures for import, normal/merge sync, reload/another page, conflict controls and retained old import after failure. account-sync-overwrite.spec.mjs checks against the real sync API that sync, import and merge do not drop account content which the device has never had. No real user/provider data is used.

# Notifications runbook

Loud Weekend records lineup additions/cancellations, announced or moved dates, ticket on-sale/low/sold-out transitions, and first timetable publication as part of a successful `ingest --publish` run. A changed start or end date produces one event with the resulting interval.
Its text says "announced" when no changed date had an earlier value and "moved" otherwise; both use the type `FESTIVAL_DATE_MOVED`. Only a ticket status that changes to available creates `TICKETS_ON_SALE`; a changed ticket link alone creates no event. A sold-out festival pass creates `TICKETS_SOLD_OUT` once per edition: its key is the same with and without day tickets on sale.
Keys contain the festival slug, edition year, event type and normalized changed value. Re-observing a change therefore returns the existing event and cannot create another delivery. Newly created
events link to their recorded festival edition, or to the festival series if the edition year is not recorded.
Existing event links and notification preferences are not rewritten.

Authenticated users configure per-event, optionally per-festival preferences at `/api/notifications/preferences` and email, Telegram, or web-push endpoints at `/api/notifications/subscriptions`. Preferences support immediate, daily, and weekly delivery. An account keeps at most ten subscriptions per channel, disabled ones included; a further enrollment removes the one that was updated longest ago. Subscription metadata is limited to 4096 characters. Each message goes to the most recently updated enabled subscription of its channel, read right before sending. The channel test (`POST /api/notifications/status`) requires a configured provider and is accepted once a minute per account and channel.

A festival preference stores the festival slug and covers every edition; published events carry `slug:year`.
A preference stored with an exact `slug:year` applies to that edition only. When several enabled preferences
of one user match an event on the same channel, the narrowest scope (edition, festival, all festivals) sets the
delivery frequency and only one delivery is queued. A disabled preference does not mute a wider enabled one.

Before contacting the provider, the dispatcher checks again that an enabled matching preference, active since
before the event, still exists. Otherwise the queued delivery becomes `SKIPPED`. The user's own channel test
needs no preference.

## Alerts for all saved festivals in one step

The first form in notification settings lists the festivals that this browser saved or marked as going or maybe,
the kinds of alerts and the favorite artists. The visitor chooses, checks the summary and confirms once for one
channel and frequency. All listed festivals are selected at first; kinds and artists are not. Nothing is added
silently: a festival or artist saved later is only listed. Artists without a linked identity, or outside the
current catalogue, are named as not possible. The planner links to the settings while a provider is configured.
The result message sits between this form and the single form below it. After either form it receives the focus.

`PUT /api/notifications/preferences/batch/` takes `festivalIds` (slugs), `eventTypes`, `artistSlugs`, `channel`
and `frequency`. One request saves 1 to 1000 alerts, counted as festivals × event types + artists. It runs in one
transaction: an unknown festival or an artist without a linked identity rejects it and nothing is saved. It writes
the same preference and artist-watch rows as the single forms. Rows that exist are enabled and get the new
frequency, as the summary announces. A repeated request adds no duplicates.

`DELETE` on the same address turns off every alert for a single festival or artist of the user, on all channels
and also if it was added one by one. The rows stay and can be enabled again. Alerts for all festivals stay on.

## Follow an artist across festivals

In notification settings, select a delivery channel and frequency, then search for
an artist in **Follow an artist across festivals**. Choose the verified catalogue
identity (the origin and unique artist slug distinguish equal names), and save.
This is an explicit opt-in, independent of saved festivals and planner favourites.
Disable or delete the artist row to unsubscribe; queued deliveries recheck that
watch in the same way as festival preferences. Disabling or deleting a watch cannot recall
a provider request already in flight or a delivered message.

Artist watches use the same authenticated preferences API with `artistId`,
`eventType: ARTIST_ADDED`, and no festival restriction. Artist lookup is authenticated,
limited to 20 linked identities and 2–100 search characters. Search failure keeps
saving disabled. Email verification and provider readiness are unchanged. The
account export includes `artistWatches` (canonical ID, channel, cadence, state and
timestamps, including effective activation); watches cascade with account/artist deletion, without exporting endpoints.

Publication compares the actual before/after lineup IDs in the existing transaction.
Only newly added, announced **linked** artists in current, non-TBA, non-hiatus editions
produce artist-watch events. An alias is resolved by the existing collision-checked
identity boundary, never by notification text. Removal, promotion, ambiguous or
unlinked identities, archived/tracking editions and unchanged publication do not
produce new artist-watch events. The publication, canonical event and queued
subscriber deliveries commit or roll back together. There is no new worker, timer,
source scan, backfill, playlist request or provider call in this path.

An edition/artist key permits one artist-watch event per edition, including after
removal/re-addition. Replays never fan out to later subscribers. Fan-out uses the latest activation time,
not the original row creation time: disabling and re-enabling after publication
cannot turn an older queued event into a retrospective alert. A database trigger
maintains activation time on false-to-true transitions for both scopes. Initial inserts
use the database insertion clock, including inside older transactions; cadence-only
edits preserve it. Artist dispatch also rejects watches re-enabled after the event.
Event and outbox creation cutoffs use the same database insertion clock. All these
naive timestamp columns explicitly use UTC, independent of the database session zone.
They retain PostgreSQL microseconds; fan-out and unsubscribe eligibility compare persisted
activation and event/outbox timestamps directly in SQL, without a JavaScript Date round trip.
Existing rows conservatively start from their last update time on migration. Existing festival
subscriptions retain their separate display-change events; choosing both scopes
can intentionally yield a festival-change alert as well as an artist-watch alert.
Each artist-watch event has at most one delivery per user/channel. Daily and weekly
scheduling, claim locking, retries and provider idempotency reuse the dispatcher.

The structural migration adds `ArtistWatch` and a nullable canonical ID on events;
existing festival preferences, keys and events are not rewritten. A separate watch
table prevents old application binaries from treating artist watches as global
festival subscriptions. Keep the additive schema on rollback. Before temporarily
running an old dispatcher, pause pending artist-event deliveries: old versions
cannot enforce artist-watch unsubscribe checks. Resume only with a watch-aware
release; do not reset sent deliveries. Do not enable real delivery as a test.
Production acceptance still requires an operator-configured protected provider
and a consenting recipient; isolated tests use mocked or loopback transports.

## Schedule and configuration

Production systemd owns dispatch scheduling. `festival-radar-notifications.timer` calls the application on its loopback port every ten minutes with a non-overlapping file lock. It does not use the public `APP_URL`. Immediate notifications are due at creation, daily digests at the next 08:00 UTC, and weekly digests at the next Monday 08:00 UTC.

Production requires `APP_URL`, `INTERNAL_API_SECRET`, `DATABASE_URL`, and at least one protected delivery configuration: `EMAIL_WEBHOOK_URL`, `TELEGRAM_BOT_TOKEN`, or the pair `WEB_PUSH_WEBHOOK_URL` plus `NEXT_PUBLIC_WEB_PUSH_VAPID_KEY`. Deploy copies only configured provider values from the protected GitHub production environment into the mode-600 release environment. Missing configuration fails closed with a provider name but never a secret value. A webhook URL needs `http://` or `https://` and no user name or password in it; any other value counts as missing.

Email is not treated as verified merely because it was entered at registration. An authenticated user requests a single-use, SHA-256-hashed verification token; the raw token is sent only through the configured email provider, expires after 30 minutes, and is deleted after use. The link opens `/notifications/confirm-email/` and carries the token in the fragment, which browsers do not send, so it does not reach access logs. Only the button on that page confirms the address, with a `POST` that passes the origin check; opening or prefetching the link changes nothing. The request to the provider ends after ten seconds. After that or any other provider error the link stays valid until it expires, because the mail may still arrive, and a new mail can be requested one minute after the last one. Email preferences, tests, event fan-out, and dispatch all fail closed until `emailVerifiedAt` is set. Telegram and web push retain their channel-specific enrollment contracts.

## Claiming, retries, and observability

Each dispatcher atomically claims due rows with PostgreSQL `FOR UPDATE SKIP LOCKED` and a unique claim token before provider access. This prevents overlapping workers from selecting the same delivery. Email and web-push requests include the delivery ID as `Idempotency-Key` and in the JSON body. Successful rows become `SENT`; failures return to `PENDING` with exponential backoff capped at one hour. Claims abandoned for more than 15 minutes are recoverable by a later run.

A network error, no answer within ten seconds, missing configuration, `408`, `425`, `429` and `5xx` count as an outage:
the delivery becomes `FAILED` only after 29 attempts, about 24 hours after the first. Any other error status refuses the
message, which becomes `FAILED` if this was at least the fifth attempt; earlier outage attempts count too. `Retry-After`
extends each wait, up to 24 hours.

After `429` or an outage answer with `Retry-After`, the rest of that channel's batch waits as well: for the requested
time, at least one second, or for ten seconds if a `429` names no time. The run continues after a wait that fits into its
200 seconds. Otherwise it ends for that channel, and the rest becomes due when the wait is over.

A run handles the channels at the same time. Each channel has its own batch, up to the requested limit, and stops after
200 seconds, so a silent provider does not delay the other channels. Deliveries that a run did not reach return to
`PENDING` without a counted attempt.

`/api/health/notification-scheduler` separates scheduler freshness from delivery readiness. It reports `schedulerStatus`, redacted provider booleans, `deliveryReady`, the current run counts, and the most recent non-empty delivery outcome. A fresh empty dispatcher run cannot erase the last delivery evidence, and a healthy timer with no configured provider is `degraded`/HTTP 503 rather than an overall healthy notification feature. The same applies while the most recent non-empty outcome has retries or failures and nothing sent; the next successful delivery clears it. Per-delivery attempts, timestamps and errors are retained in PostgreSQL. The user can read these errors, so they are fixed texts with at most the HTTP status, never the original error. Provider request bodies contain only the configured destination and notification content.

## Recovery

1. Inspect the systemd service result and `/api/health/notification-scheduler`, then inspect delivery status in PostgreSQL by ID. Never paste endpoint or secret columns into an issue.
2. Correct provider configuration or availability, redeploy the protected environment when configuration changed, and start `festival-radar-notifications.service`. Pending deliveries keep their scheduled retry time; stale claims recover after 15 minutes.
3. To retry a terminal failure after the cause is fixed, set only that delivery to `PENDING`, clear `claimedAt`, `claimToken`, and `lastError`, and set `nextAttemptAt=timezone('UTC', NOW())` (the column holds UTC). Preserve `attempts` for audit history.
4. Do not reset a `SENT` delivery. If a provider timed out after accepting a request, verify the provider using the delivery ID/idempotency key before changing state.

The staging end-to-end test uses a disposable PostgreSQL database and local provider receiver to prove detected change → persisted event/delivery → claimed due delivery → one provider request. No production destination is contacted.

### Opt-in DB due ingestion outbox (not scheduled)

The `--db-due --publish` ingestion path stages each supported notification event in
`IngestionNotificationOutbox` in the **same database transaction** as its catalog
publication. It does not POST to `/api/notifications/events/`; manual ingestion
continues to use that endpoint unchanged. The dedupe key and event snapshot are
persisted at publication time. Subscriber eligibility uses that outbox publication
timestamp, not the later drain/event-insertion time, so delayed processing cannot
notify users who subscribed after publication. Observation and event-insertion
timestamps remain distinct and are not rewritten. If multiple changes in one publication share a
dedupe key, the first change wins, as with sequential endpoint upserts. A worker
crash or unavailable API after the catalog commit cannot erase the notification
effect or trigger re-publication.

After deploying the migration, an operator may explicitly run
`npm run notifications:drain-db-due` with `DATABASE_URL` set. The separate
processor locks pending rows with `SKIP LOCKED` and commits event upsert,
subscriber-delivery creation and outbox acknowledgement in one transaction.
Failures roll back all three; reruns and concurrent drainers do not create
extra event/delivery rows. Each invocation processes at most 100 rows; repeat
as required and monitor `deliveredAt IS NULL` counts. This slice intentionally
adds no timer, workflow dispatch or production opt-in. Rollout still needs a
reviewed independent schedule, monitoring/retry alerts, and a production gate
for the opt-in DB due publisher. Existing provider dispatch retains its own
at-least-once network semantics (Telegram in particular has no end-to-end
exactly-once guarantee after successful send but before acknowledgement).

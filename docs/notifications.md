# Notifications runbook

Loud Weekend records added artists, announced or moved dates and ticket on-sale/low/sold-out transitions when an import publishes them. [Approved administrator changes](#approved-administrator-changes) create the same alerts. Only they create `ARTIST_CANCELLED`, because an import never publishes a removal. The [timetable import](timetables.md) creates `TIMETABLE_PUBLISHED` once, for the first timetable of a current edition. A changed start or end date produces one event with the resulting interval.
Its text says "announced" when no changed date had an earlier value and "moved" otherwise; both use the type `FESTIVAL_DATE_MOVED`. Only a ticket status that changes to available creates `TICKETS_ON_SALE`; a changed ticket link alone creates no event. A sold-out festival pass creates `TICKETS_SOLD_OUT`, also when day tickets are on sale; a change between these two states is not a second sellout. A change from low to available is not a new sale.
Keys contain the festival slug, edition year, event type and normalized changed value. A date or a ticket state can return, so its key also contains the publication. A repeated check publishes nothing and creates no event.
Returned tickets therefore alert again. The same ticket state of a festival reaches a user at most once in 24 hours after it was sent. A delivery that still waits on the same channel, for example for a weekly digest, also holds back another one. A skipped or failed delivery does not, and neither does a waiting one whose alert was turned off in the meantime. A different state is never held back. While an alert about a different, later state still waits on the channel and is not turned off, neither rule applies: a return to the earlier state is queued even within the 24 hours, so that the message ends with the current state. Newly created
events link to their recorded festival edition, or to the festival series if the edition year is not recorded.
Existing event links and notification preferences are not rewritten.

Authenticated users configure per-event, optionally per-festival preferences at `/api/notifications/preferences` and email or web-push endpoints at `/api/notifications/subscriptions`. A Telegram chat [connects itself](#connect-telegram). Preferences support immediate, daily, and weekly delivery. An account keeps at most ten subscriptions per channel, disabled ones included; a further enrollment removes the one that was updated longest ago. Subscription metadata is limited to 4096 characters. A message goes to [every enabled browser](#browser-push) and to the connected Telegram chat, read right before sending. The channel test (`POST /api/notifications/status`) requires a configured provider and is accepted once a minute per account and channel.

A festival preference stores the festival slug and covers every edition; published events carry `slug:year`.
A preference stored with an exact `slug:year` applies to that edition only. An enabled preference for a festival or edition that does not exist is refused. When several enabled preferences
of one user match an event on the same channel, the narrowest scope (edition, festival, all festivals) sets the
delivery frequency and only one delivery is queued. A disabled preference does not mute a wider enabled one.

An alert for Telegram or browser push can be saved before a chat or browser is connected, for example on a computer for
the browser of a phone. Nothing is delivered until then. Every form in the settings starts with the first connected
channel, or else with the first one that can be used. If the chosen channel is not connected, the form and the result
of saving say so and link to **Channel enrollment**. The list says it at each alert that delivers nothing. A channel
without a configured provider is named as not available, in the forms and next to its disabled button, and the page
asks for no email verification that cannot be sent.

Before contacting the provider, the dispatcher checks again that an enabled matching preference, active since
before the event, still exists. Otherwise the queued delivery becomes `SKIPPED` and its change is left out of the
message. Nothing is sent when no change remains. The user's own channel test needs no preference.

## Approved administrator changes

Approving a festival change in the admin console alerts followers about dates, ticket states and added or removed
artists. The alert is stored in the transaction that publishes the change.

A draft can change both dates or both roster lists, and each field gets its own decision. The alert then waits for
the second decision and describes the result: one date interval, and nothing about an artist who only moves between
headliners and line-up. To move an artist, put both lists into one draft. If the second change is rejected or ends
as a conflict, the alert covers the first change alone, and an artist whose move stays incomplete is announced as
cancelled. A delayed alert leaves out what no longer holds, such as a replaced date or a removed artist who is on
the roster again.

When you repair wrong catalogue data, select **Correction: do not alert subscribers** before the approval. API clients send
`"correction": true` with the decision to `POST /api/admin/changes/<id>/`. Neither festival nor artist followers get
an alert about this change. The audit entry and the publication record the mark.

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
limited to 20 linked identities and 2–100 search characters. It matches and ranks names and aliases
like the other artist searches (`lib/discovery-suggestions.ts`), so accents are optional. Search failure keeps
saving disabled. Email verification and provider readiness are unchanged. The
account export includes `artistWatches` (canonical ID, channel, cadence, state and
timestamps, including effective activation); watches cascade with account/artist deletion, without exporting endpoints.

Publication compares the actual before/after lineup IDs in the existing transaction.
Only newly added, announced **linked** artists in current, non-hiatus editions
produce artist-watch events. An edition with the status `TBA` counts only when its start date is published.
An alias is resolved by the existing collision-checked identity boundary, never by
notification text. Removal, promotion, a marked correction, ambiguous or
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

Production requires `APP_URL`, `INTERNAL_API_SECRET`, `DATABASE_URL`, and at least one protected delivery configuration: `EMAIL_WEBHOOK_URL`, the three values for [Telegram](#connect-telegram), or `AUTH_SECRET` for [browser push](#browser-push), which needs no other configuration. Deploy copies only configured provider values from the protected GitHub production environment into the mode-600 release environment. Missing configuration fails closed with a provider name but never a secret value. A webhook URL needs `http://` or `https://` and no user name or password in it; any other value counts as missing.

Email is not treated as verified merely because it was entered at registration. An authenticated user requests a single-use, SHA-256-hashed verification token; the raw token is sent only through the configured email provider, expires after 30 minutes, and is deleted after use. The mail is in the [language of the pages](../lib/language-preference.ts). The link opens `/notifications/confirm-email/` and carries the token in the fragment, which browsers do not send, so it does not reach access logs. Only the button on that page confirms the address, with a `POST` that passes the origin check; opening or prefetching the link changes nothing. The request to the provider ends after ten seconds. After that or any other provider error the link stays valid until it expires, because the mail may still arrive, and a new mail can be requested one minute after the last one. Email preferences, tests, event fan-out, and dispatch all fail closed until `emailVerifiedAt` is set. Browser push needs the browser's own permission, and Telegram needs the confirmation below.

## Browser push

The site sends standard Web Push messages itself, without a provider account. The browser asks for permission only
after a click on **Enable browser push**. On an iPhone or iPad the site must first be on the home screen; the settings
say so there. Every browser is enabled on its own, up to ten for each account. A browser belongs to the account
that enabled it last.

**Keys.** The key pair of the site (VAPID) is derived from `AUTH_SECRET`, see `lib/web-push.ts`. No other secret is
stored, and the settings page gets the public key from the server. A new `AUTH_SECRET` also changes this pair: the
push services then refuse the old subscriptions, and every user has to enable push again. The settings page
replaces the old subscription of the browser.

**Addresses.** The server sends only to the push services of Chrome, Firefox, Safari and Edge over HTTPS. Another
address is refused with `422` when a browser enrolls. The dispatcher checks a stored address again, follows no
redirect and does not read the answer.

**Content.** Title, text and link are encrypted for the browser, so its push service cannot read them. They name only
published changes at festivals and artists, because a locked screen may show them. A click opens the festival or, if
there is no single one, the announcements.

**Delivery.** `deliveredTo` stores which browsers have received a message. A retry goes only to the others. `404` and
`410` remove the subscription. The message is `SENT` when one browser has it and no other needs a retry, and `SKIPPED`
when no browser is left. The push service keeps a message for up to seven days for a browser that is offline.

**End.** Push in a browser ends when its session is ended on purpose. After the next sign-in, the user enables it again.

- **Sign out** deletes the entry of this browser together with the session. The browser then unsubscribes and closes the
  alerts that it still shows.
- **Sign out all other devices** and a new password delete the entries of all other browsers together with their
  sessions. Telegram stays connected. A message that a push service already has can still arrive.
- **Delete account** deletes all entries, and this browser unsubscribes.

A browser that does not answer cannot hold back these actions. A sign-out of this or of the other devices and a new
password wait at most three seconds for the push address of this browser. A sign-out of this device then waits at most
three more seconds for the browser to unsubscribe. If the address stays unknown:

- A sign-out of this device keeps the entry of this browser. Alerts can go on until the browser unsubscribes.
- A sign-out of the other devices and a new password delete the entry of this browser too. The user enables push again.

An expired session does not end push, because the user may still want the alerts. A browser without a session, or with
another account that has no browser of its own, offers **Stop alerts in this browser** in the notification settings.
The button appears as soon as the browser reports its subscription, also if this takes longer than three seconds.
It unsubscribes the browser, and the server removes the entry when the push service refuses the next message.
Without a confirmation from the browser within three seconds, the settings report a failure and keep the button.
All tabs of a browser share one subscription and a Web Lock for it. Enabling push waits up to three seconds for a late
end in any tab, which could otherwise remove the new subscription. Ends do not wait for each other.

## Connect Telegram

1. The user chooses **Connect Telegram** in the notification settings and gets a link to the bot.
2. The user opens the link and starts the bot. Telegram sends the bot `/start` with the code from the link.
3. The server connects the chat that sent the code, and the bot confirms it there. On the way back, the settings
   also confirm it, show the end of the chat ID and no longer offer the used link.

The code works once and for ten minutes. A new link replaces the previous one, and the database keeps only the SHA-256
digest. The bot refuses a used or expired code and links to the settings. The API accepts no chat ID from a browser.
An account has one Telegram chat; another confirmed chat takes its place. The bot connects only private chats and
ignores groups, where every member could read the code.

`/stop` in the chat removes the chat from every account, and **Delete** in the settings removes it from the user's own
account. Queued alerts then become `SKIPPED`. A message that is already on its way to Telegram cannot be recalled.

Telegram entries without `confirmedAt` are older than this confirmation. They appear as disabled and are never used;
the next confirmed chat of the account replaces them.

### Set up the bot (owner)

Telegram stays off until all three secrets exist in the GitHub `production` environment and are deployed:

- `TELEGRAM_BOT_TOKEN`: the token that BotFather issued.
- `TELEGRAM_BOT_NAME`: the username of the bot without `@`.
- `TELEGRAM_WEBHOOK_SECRET`: a random value for the webhook, for example from `openssl rand -hex 32`. Telegram
  allows 1 to 256 letters, digits, `_` and `-`.

After the deployment, register the webhook once from a private shell with the same values. The final slash is
required because Telegram does not follow the redirect to it.

```bash
curl --config - <<EOF
url = "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/setWebhook"
data-urlencode = "url=https://loudweekend.eu/api/notifications/telegram/webhook/"
data-urlencode = "secret_token=$TELEGRAM_WEBHOOK_SECRET"
data = "allowed_updates=%5B%22message%22%5D"
EOF
```

The method `getWebhookInfo` shows the registered address and the last error. The site answers `401` to a request
without the secret, so register the webhook again after a new secret is deployed. Then connect your own chat, send a
test from the settings, and end it with `/stop`.

## One message for several changes

A run combines the due changes of one user, channel and frequency. A daily or weekly message has a section for each
festival. Immediate alerts are combined for each festival edition, so the changes of one publication arrive together.
A change that is queued after a run has claimed the message goes into the next one.

A date or a ticket state that returned is named once, at its latest place, so the message ends with the current state.

Artists of a festival alert share a line, for example "New artists (12): …". An alert for a followed artist keeps its
own line. Artists come after the other changes of their festival, and every festival keeps its link.

The text has at most 4096 characters for Telegram, 1000 for web push and 20,000 for email. A longer message names as many
changes of each festival as fit and counts the others, for example "and 12 more changes". Dates and ticket states that a
later change of the message replaced are left out first. Festivals without room for one change are counted at the end,
with a link to the announcements.

The text is in the language of the account and in English if it has none. `lib/notification-copy.ts` holds the wording.
It is built from the change in the event; the English `message` of an event is for operators. Every message has a link
to the alert settings, a browser push message has it as a button where the browser supports that.

The deliveries of a message get the same `messageId` before the first attempt: the delivery ID for a single change,
otherwise a hash of all delivery IDs. They also keep the language of this attempt, so that a changed account
language does not change the message. A retry takes these deliveries only and sends the same text. If the user stopped
following one of the changes in the meantime, the rest becomes a different message with another ID. Status, attempts
and errors stay on the delivery of each change.

## Claiming, retries, and observability

Each dispatcher atomically claims due rows with PostgreSQL `FOR UPDATE SKIP LOCKED` and a unique claim token before provider access. This prevents overlapping workers from selecting the same delivery. The claims of a channel take turns, so that two workers do not share out the changes of one message. Email requests include the message ID as `Idempotency-Key` and as `deliveryId` in the JSON body. A push message carries it as well, so that a browser shows a repeated message only once. Successful rows become `SENT`; failures return to `PENDING` with exponential backoff capped at one hour. Claims abandoned for more than 15 minutes are recoverable by a later run.

A network error, no answer within ten seconds, missing configuration, `408`, `425`, `429` and `5xx` count as an outage:
the delivery becomes `FAILED` only after 29 attempts, about 24 hours after the first. Any other error status refuses the
message, which becomes `FAILED` if this was at least the fifth attempt; earlier outage attempts count too. `Retry-After`
extends each wait, up to 24 hours.

After `429` or an outage answer with `Retry-After`, the other messages for this provider wait as well: for the requested
time, at least one second, or for ten seconds if a `429` names no time. A run waits if that fits into its 200 seconds.
Otherwise the messages become due when the wait is over. For email and Telegram this ends the run of the channel. Each
[push service](#browser-push) is a provider of its own, and the run goes on with the browsers of the others. An account
with browsers of several services gets the message there now and on the paused one after the wait.

A run handles the channels at the same time. Each channel has its own batch, up to the requested number of messages,
and stops after 200 seconds, so a silent provider does not delay the other channels. Deliveries that a run did not
reach return to `PENDING` without a counted attempt. If a browser of the account uses a push service whose
pause is not over, they become due when it ends.

`/api/health/notification-scheduler` separates scheduler freshness from delivery readiness. It reports `schedulerStatus`, redacted provider booleans, `deliveryReady`, the current run counts, and the most recent non-empty delivery outcome. A fresh empty dispatcher run cannot erase the last delivery evidence, and a healthy timer with no configured provider is `degraded`/HTTP 503 rather than an overall healthy notification feature. The same applies while the most recent non-empty outcome has retries or failures and nothing sent; the next successful delivery clears it. Per-delivery attempts, timestamps and errors are retained in PostgreSQL. The user can read these errors, so they are fixed texts with at most the HTTP status, never the original error. Provider request bodies contain only the configured destination and notification content.

## Recovery

1. Inspect the systemd service result and `/api/health/notification-scheduler`, then inspect delivery status in PostgreSQL by ID. Never paste endpoint or secret columns into an issue.
2. Correct provider configuration or availability, redeploy the protected environment when configuration changed, and start `festival-radar-notifications.service`. Pending deliveries keep their scheduled retry time; stale claims recover after 15 minutes.
3. To retry a terminal failure after the cause is fixed, set only the `FAILED` deliveries with that `messageId` to `PENDING`, clear `claimedAt`, `claimToken`, and `lastError`, and set `nextAttemptAt=timezone('UTC', NOW())` (the column holds UTC). Preserve `attempts` for audit history.
4. Do not reset a `SENT` delivery. If a provider timed out after accepting a request, verify the provider using the `messageId` (idempotency key) before changing state.

The staging end-to-end test uses a disposable PostgreSQL database and local provider receiver to prove detected change → persisted event/delivery → claimed due delivery → one provider request. No production destination is contacted.

### Event outbox

Every [catalogue writer](ingestion-persistence.md#effects-of-each-catalogue-writer) with a festival alert
stages its events in `IngestionNotificationOutbox` in the **same database transaction** as its catalog
publication. No HTTP route accepts events. The dedupe key and event snapshot are
persisted at publication time. Subscriber eligibility uses that outbox publication
timestamp, not the later drain/event-insertion time, so delayed processing cannot
notify users who subscribed after publication. Observation and event-insertion
timestamps remain distinct and are not rewritten. If multiple changes in one publication share a
dedupe key, the first change wins. A worker crash after the catalog commit cannot erase the notification
effect or trigger re-publication.

Each [scheduled ingestion tick](db-due-manual-operation.md) drains the outbox, even if its fetch
failed or found nothing to do. An operator can run `npm run notifications:drain-db-due` with
`DATABASE_URL` set. The processor locks pending rows with `SKIP LOCKED` and commits event upsert,
subscriber-delivery creation and outbox acknowledgement in one transaction.
Failures roll back all three; reruns and concurrent drainers do not create
extra event/delivery rows. Each invocation processes at most 100 rows; repeat
as required and monitor `deliveredAt IS NULL` counts. Existing provider dispatch retains its own
at-least-once network semantics (Telegram in particular has no end-to-end
exactly-once guarantee after successful send but before acknowledgement).

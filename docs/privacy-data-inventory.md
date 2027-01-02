# Privacy review: application data inventory

This is an engineering inventory for the review in [#430](https://github.com/KirDE/loud-weekend/issues/430), not a public privacy notice. Compare these code facts with the exact release and deployed configuration before publishing any disclosures. No production configuration or records were inspected for this inventory.

## Application data flows

| Area | Data and behavior in code | Evidence |
| --- | --- | --- |
| Accounts and sign-in | Accounts store email, a password hash for password authentication, verification state and, once chosen, the language of the pages. The session cookie carries an opaque token; the database stores its hash. Sessions stop authenticating after 30 days, and logout deletes the current session. Users can end all their other sessions, and a new password ends them too. Each sign-in or registration deletes up to 100 expired sessions of any account, oldest first; the [operator command](../scripts/admin-operator.mjs) deletes its own. Passkey credentials store public credential material and usage metadata; the five-minute ceremony cookie carries encrypted challenge state. Verification tokens are hashed, expire after 30 minutes and are single-use. Password sign-in and registration limits keep digests of the email and the proxy-supplied client network in process memory; they count for 15 minutes and are not written to the database. | [Authentication](../lib/auth.ts), [password limits](../lib/password-attempts.ts), [passkeys](../lib/passkeys.ts), [email verification](../lib/email-verification.ts), [schema](../prisma/schema.prisma) |
| Google sign-in | Enabled by deployment settings. Sign-in exchanges an authorization code with Google and checks identity claims. The app persists the linked Google subject, not a Google access or refresh token. | [Google flow](../lib/google-authorization.ts), [account link](../lib/google-accounts.ts) |
| Planning and sharing | The planner supports browser-local state, explicit account synchronization, and separately created read-only share links. Copies on other devices, downloaded files and recipient copies are not erased by clearing one browser. With explicit consent, a public plan link grants access to validated festival attendance only, including later attendance edits. The public page labels each entry with catalogue facts: festival name, city, and the chosen edition's dates and link. The link expires within 30 days and can be replaced or revoked without removing the plan. Legacy tokens do not carry the new consent and no longer resolve. | [Account collections](account-collections.md), [share readback](../app/api/share/%5Bslug%5D/route.ts), [schema](../prisma/schema.prisma) |
| Groups and calendar | Account owners can create group trips and invite other accounts via expiring tokens. Votes and comments are linked to their authors. Each member chooses a trip-only name when joining. The owner sees it in the invitation list, and all members see it next to comments. It is deleted when the member leaves, is removed or deletes the account. Account IDs and email addresses are not shown to other members. A calendar subscription has a separate bearer URL; only its digest is stored. Third-party calendars may keep copies. | [Group trips](../lib/group-trips.ts), [schema](../prisma/schema.prisma) |
| Spotify | Connecting starts an OAuth flow with a ten-minute state cookie. The connection stores provider identity and encrypted credentials; the relevant playlist actions can send track selections to Spotify. An import requested by the user saves up to 500 playlists in the account's collections document: Spotify ID, name, link, cover image URL, track count and the owner's display name or Spotify ID, plus the import time. The requested access includes private and collaborative playlists. The saved list is part of the account export. It stays until the next import replaces it or the account is deleted; there is no separate removal. | [Connect](../app/api/spotify/connect/route.ts), [callback](../app/api/spotify/callback/route.ts), [selection playlist](../app/api/spotify/selection-playlist/route.ts), [import](../app/api/spotify/sync/route.ts), [saved list](../lib/collections.ts) |
| Song players on artist pages | The list of songs and links contacts no provider by itself. After "Open player", the browser loads a frame from `open.spotify.com` or `www.youtube-nocookie.com`. "Open player with all songs" loads one frame from `www.youtube-nocookie.com` with the IDs of all matched videos in its address. That provider then receives the IP address, browser data and the site's origin, and can store data in the browser. Closing the player removes the frame, not data the provider already has. The app stores nothing about it. | [Artist songs](../components/ArtistRepertoire.tsx) |
| Artist pictures and texts | The site stores and serves its own copies, so an artist page sends no visitor data to Wikimedia. Each picture has the name or user name of its author as Wikimedia Commons states it, because the licence requires that. A complaint is handled with the [withhold command](db-artist-enrichment-publication.md#pictures-and-biographies). | [Media job](../lib/catalog/artist-media-job.ts), [schema](../prisma/schema.prisma) |
| Notifications and verification email | Preferences select event scope, channel and frequency. Explicit artist watches store canonical artist IDs, channel, frequency, enabled state and effective activation timestamp separately from festival preferences; the private account export includes these watches. A browser subscription stores the address that the browser's push service issued and the public keys of the browser, until [push ends](notifications.md#browser-push) in this browser, the user deletes it, another account enables push there or the account is erased. A Telegram chat ID is stored after the chat confirmed it with a one-time code; the code works for ten minutes and is stored only as a digest. Delivery records track scheduling, outcomes and diagnostic information. With providers configured, verification email and notifications transmit recipient and message data needed by the selected delivery channel. A browser push message goes encrypted to the push service of that browser (Google, Mozilla, Apple or Microsoft), which sees the address and the time, not the text. | [Notification routes](../app/api/notifications), [notification delivery](../lib/notifications.ts), [push in the browser](../lib/browser-push.ts), [verification email](../lib/email-verification.ts) |
| Festival submissions and editorial review | The public form stores submitted festival details and optional free text, a reference, deduplication fingerprint and salted digest of a proxy-supplied client address for rate limiting. If mail delivery is configured, the form also offers an optional email address for one reply about the outcome. The address and the page language are stored apart from the request. The address is deleted after the reply, or after 90 days without one; a salted digest stays so that a repeated request sends no second mail. A salted digest of the proxy-supplied client address limits new reply addresses; it is deleted after 90 days. The configured mail relay receives the address and the reply. Editorial work can record actor identity, decisions and evidence. A salted digest is not evidence of anonymous collection. | [Submission route](../app/api/submissions/route.ts), [replies](../lib/festival-requests/replies.ts), [schema](../prisma/schema.prisma) |
| Correction reports | The form on festival, edition and artist pages needs no account, and the route does not read the session. A report stores the festival edition or artist (ID and name, for an edition the year), the type of correction, the official source link, optional free text up to 500 characters, the time, a deduplication fingerprint and a salted digest of the proxy-supplied client address for rate limiting. The decision adds accepted or dismissed, its time and the reviewer's user ID. This ID is not a database relation, so it stays after the reviewer's account is deleted. No code deletes reports. | [Report route](../app/api/corrections/route.ts), [storage and decision](../lib/correction-reports.ts), [schema](../prisma/schema.prisma) |
| Browser storage and public caching | A language chosen with the language control is stored in local storage and in a cookie with the same value. The server reads the cookie to render the page. Local storage also holds the language that the site showed last, for the offline page. Session storage keeps the comparison and, for an expanded result list, the number of shown cards with the active filters, including the search text and the chosen place. These values last until the tab is closed or "Clear local data" is used in that tab. The service worker caches eligible public resources and rejects private responses for the public catalog. The account-data export is explicitly not cacheable. | [Language preference](../lib/language-preference.ts), [kept results](../components/useKeptResults.ts), [service worker](../public/sw.js), [export](../app/api/auth/export/route.ts) |
| Typefaces | The build downloads the font files from Google Fonts, and the site serves them itself. Opening a page sends no font request to Google. | [Fonts](../app/fonts.ts) |
| Analytics | Where configured, the client sends pathname and locale, strips query and fragment, and honors browser DNT/GPC signals. This does not establish how proxies, access logs or a configured endpoint handle network metadata. Product event counters need the same footer choice and honor the same signals. They are off unless both the build and the server enable them; [their guide](analytics/product-events.md) lists the stored fields. The pruning script covers both aggregates and defaults to 90 days when run; this is not proof of a deployed schedule or policy. | [Client](../lib/privacy-analytics.mjs), [page-view route](../app/api/analytics/page-view/route.ts), [pruning script](../scripts/prune-analytics.mjs) |

The authenticated export provides a session-scoped JSON download of allowlisted product data. It includes the linked Google account ID with the date of the link, and the seasons and creation date of the calendar subscription. It omits authentication secrets, bearer share and calendar URLs, the calendar key digest, provider credentials, push endpoints and internal diagnostics. It also omits group-trip records, editorial records and plans stored only in the browser. [The exclusion list](../tests/support/account-export-exclusions.ts) gives the reason for each account relation that is left out; the account route test fails when a new relation is neither exported nor listed. It does not clear the browser or revoke sessions. Token expiration, disabling a setting, logout and account deletion have different effects; none should be described as equivalent.

The planner keeps a copy of the last synchronized account documents in the
[browser's storage](../lib/planner-storage.ts); "Clear local data" removes it, but signing out does not.

## Inputs for operator review

- The operator and public contact in the [EN/DE/RU draft](legal-notices-draft.json) come from
  [Kir-IT’s Impressum](https://kir-it.de/impressum) and [privacy notice](https://kir-it.de/datenschutz).
  The source's statements about cookie-free static hosting, the absence of analytics and log rotation
  are specific to kir-it.de and have not been carried over to Loud Weekend.
- Production verification (1 December 2026): the domain’s Plesk logrotate file specifies weekly rotation
  with ten rotated files. The app container has a 90-day analytics prune window and its host retention
  timer is active. Spotify is configured. Google sign-in, product event counters, and the app’s
  email and Telegram delivery configuration are not enabled in the running web container. Browser push needs
  no configuration since #1128 and sends only to browsers that a user has enabled.
  This observation did not include recipient records or environment secret values.
- The release changes analytics to explicit opt-in via a persistent footer choice; DNT/GPC override
  that choice. Unconsented or legacy client requests are ignored by the API. Neither analytics
  transport sends a browser cookie or referrer. Access logs and aggregate counters have independent retention.
- Recheck recipient and transfer details before enabling a new provider and update all three notices
  before changing retention or adding an analytics purpose. No fixed backup lifetime or general
  account/record retention schedule was verified from the web configuration.
- Specify retention and deletion semantics per data class, including expired tokens, queued and sent deliveries, provider connection revocation, public shares, backups and editorial actor records. Several editorial relations restrict deletion of referenced users; define how operator-managed requests involving such records are handled.
- Open owner decisions that the draft leaves out: the legal basis and retention period of correction reports, including
  the reviewer's user ID; the legal basis of the Spotify connection and of the saved playlist list, which can name other
  people, and whether that list is removed earlier than the account; and, before product event counters are
  switched on, approval of the footer consent and the 90-day window for them.
- Validate deletion with disposable fixtures: revoke every active session, prevent further queued deliveries, handle linked credentials and public share access, and confirm the agreed handling of retained records. Then verify localized links and disclosures against the same release.

## Release checklist

- Obtain the operator-approved content in English, German and Russian. Set `LEGAL_NOTICES_JSON`
  to one compact JSON object with `en`, `de` and `ru` keys. Each locale has
  `impressum` (non-empty array of plain-text paragraphs) and `privacy` (non-empty array
  of objects, each with a `heading` and a non-empty `paragraphs` array). Exact operator
  identity, service address and contact information must come from the operator, not from GitHub.
  Missing or malformed content does not publish any of the pages or links.
- For production set the GitHub Actions `production` environment variable `LEGAL_NOTICES_JSON`
  to the approved JSON. The deployment workflow base64-encodes the UTF-8 bytes for the systemd env file,
  and the container launcher passes that value to the app. Do not copy the draft into this variable:
  confirm recipients and transfers, log/backup retention and the legal bases for each activity, including
  the decision on consent for statistics and browser storage. Leave both settings unset until approved.
- Verify footer links, localized headings, canonical and alternate URLs, contact details, and privacy rights
  instructions on the target release using its actual runtime configuration. Do not equate DNT/GPC support
  with consent or the absence of all tracking. Adjust deployment or consent handling if required by review.
- Use `ACCOUNT_SELF_DELETION_ENABLED=true` only after approving the live-database erasure policy, external
  cleanup, backup retention and a manual request channel. The API requires a same-origin request, explicit
  confirmation and a session created in the last ten minutes. Privileged and editorially referenced accounts
  must go through the operator; a restricted delete leaves the whole account unchanged.
- Successful deletion atomically removes the account and cascades to sessions, provider links and stored
  credentials, synced documents, bearer shares, running orders, group-owned trips, votes/comments, calendar
  subscription and account notification subscriptions and delivery records. A dispatcher rechecks queued claims
  before sending; a provider transfer already in progress cannot be recalled. Deletion is local to the live DB:
  it does not erase backups, logs, already sent messages, browser state, saved files, third-party copies or
  externally granted Spotify authorization. Verify the approved process for those cases separately.

## Public plan link rollout

A public plan link shows the synced attendance for every season, by year and festival. The owner agrees
to this scope (`festival-attendance-v2`) when creating or replacing a link, and its token starts with
`plan2-`. Owners of older `plan1-` links were told that other seasons stay private. These links show only
the 2027 choices until they expire, at most 30 days after they were created. Releases before this scope
answer `plan2-` links with Not Found.

Deploy the owner UI and both public readers together. All legacy plan and non-plan tokens return Not
Found; personal documents are unchanged. If rolling back, keep the public and owner share endpoints
disabled at the edge until the attendance-only build is restored. Do not return to readers that expose
the full synchronized document or accept legacy tokens. An in-flight response or an earlier recipient's
copy cannot be revoked retroactively.

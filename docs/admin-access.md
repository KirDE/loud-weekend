# Administrative access

Administrative access is deny-by-default and uses two independent server-side gates. The account email must be present in the protected `ADMIN_EMAILS` deployment allowlist, and its persisted database role must be `EDITOR` or `ADMIN`. The allowlist never grants privileges to a `USER` by itself. `EDITOR` may read the console and the [page of each source](ingestion-health.md#the-page-of-one-source), review changes, and save drafts, while only `ADMIN` may trigger refresh operations. The pages and every admin API route enforce both gates server-side for signed-in accounts. Every cookie-authenticated mutation, including logout, requires an exact same-origin `Origin` header before it may change session or database state, and every accepted administrative mutation records the authenticated session user in `AdminAuditEntry`.

Requests with a missing, opaque (`null`), malformed, path-bearing, or foreign `Origin` fail closed with 403. Password sign-in, registration and both steps of the email verification apply the same check. Production-owned service routes use a separate bearer-token boundary and intentionally do not use the browser-origin guard; cookie-authenticated non-browser clients must send the configured application origin explicitly.

Role assignment is an operator-only database operation. From a trusted deployment shell with `DATABASE_URL` configured, run:

```sh
npm run admin:assign-role -- editor@example.com EDITOR
npm run admin:assign-role -- editor@example.com EDITOR --confirm
```

The first command changes nothing and ends with exit code 2. It shows the account ID, the creation date, whether and when the email was confirmed, the sign-in methods and the current role. The second command shows the same and then changes the role.

Anybody can register an unused address, so the email alone does not show whose account it is. Before you use `--confirm` to grant a role, contact the person over a channel that you already trust and compare:

- **Account ID:** it must equal the `account.id` value in the person's account data download.
- **Creation date and sign-in methods:** they must match what the person tells you. An unknown passkey or Google link means that somebody else may have access.
- **Confirmed email:** `no` means that nobody has shown access to the mailbox. Rely on the account ID then.

Do not grant the role if the account ID or a sign-in method does not match.

Use `USER` to revoke access. The application exposes no public role-assignment endpoint.

After deployment, smoke-test `/admin` and `/api/admin` as anonymous, an allowlisted ordinary user, editor, and administrator accounts. Anonymous and ordinary-user requests must be denied, including when the ordinary user's email is allowlisted. Editors must be denied refresh with 403, and administrators must be able to trigger a refresh. Cross-origin mutation requests must return 403 for every role.

## Festival and link drafts

A saved draft records the current catalogue value of each changed field and the current edition.
The review queue shows that value as "Current". Approval publishes the draft only while the catalogue
still has this value and this edition. If an import or another review changed either of them, the approval
changes nothing in the catalogue and the change ends as `CONFLICT`. Queue the edit again to review it
against the newer value. A field that already has the drafted value is not a conflict.

Drafts that were saved without this record also end as `CONFLICT` on approval and must be queued again.

Saving and approval both refuse an empty name or city, an unknown status or ticket status, an impossible date,
an end date before the start date and a date outside the edition year (`invalid_values`). A date that the draft
does not contain keeps its catalogue value in this check. An empty date removes the date.

Each date of a draft has its own approval and must fit the other date in the catalogue. If both dates move to a
later week, the approval of the start date answers `other_date_first` until the end date is approved. The console
says so in a notice, and the change stays pending. If only the old or only the new dates cross New Year, often
neither order works, and both approvals answer `invalid_values`. In this case save the new start date with an empty
end date, approve the end date first, and then save the new end date.

Official and ticket links must be complete `http` or `https` addresses without a user name or password, at
most 2,048 characters long. Saving and approval both refuse any other value. An empty ticket link removes the link.

The setlist.fm link belongs to the festival, not to one edition, so the pages of all years show it. It must be the page
of the festival on setlist.fm, `https://www.setlist.fm/festivals/<name>-<id>.html`. A page of one year or a search is
refused. An empty value removes the link, and the festival page then shows no setlist.fm tile.

The console offers a list of countries and sends the ISO code. The review queue shows the English name, and
the approval writes the name and the code together.

A published change of the city or country clears the stored coordinates, also when an import proposed it,
because they describe the old place. The editor shows this before saving, and the record of an approved change
keeps the cleared values. New coordinates (`"48.2, 16.4"`, latitude first) are a separate change that names their
city and country. Their approval answers `catalogue_conflict` until the catalogue has that city and country, so
approve those changes first. An empty value removes the coordinates.

The editor has one list for the headliners and one for the other acts, with one act per line. A draft replaces
the whole list. If an act leaves a list, the draft must name a page on the official festival site that confirms
it, for example the cancellation notice or the full lineup (`removalNotice` in the API). A direct subdomain of
the official site is also accepted. The application does not open this page. The reviewer does: the review queue
shows the removed acts and the link, and the audit entry of the decision keeps both.

- An act that changes from one list to the other also leaves a list. Approve that change first.
- A draft that was saved without such a page ends as `CONFLICT` on approval and must be queued again.
- A source that still names a removed act can add it again.
- The admin console [lists acts](ingestion-health.md#acts-missing-from-the-official-pages) that the official pages no
  longer name.

## Password sign-in limits

Password sign-in allows 10 failed attempts in 15 minutes for one account from one network, 50 for one network across all accounts and 100 for one account across all networks. Registration with a password allows 20 requests in 15 minutes from one network. A network is an IPv4 address or an IPv6 /64. Further requests get `429` with `Retry-After` before any password work, and these limits answer the same for unknown accounts. A successful sign-in does not count as a failed attempt, but one network may send at most 200 password sign-ins in 15 minutes, whatever their result. Passkey and Google sign-in are not affected.

Attempts from about ten networks can still block the password sign-in of one account for 15 minutes at a time, and they can repeat it. An administrator session that is already open keeps working, and a restart of the web service clears the counters. A second sign-in method helps only if it was set up before.

Password hashes are computed one at a time, because hashing blocks the web process. At most 20 may be pending, and at most 3 of them from one network. Beyond that, sign-in and registration also answer `429`.

The counters live in the memory of the single web process and are lost on restart. They hold digests, not addresses or emails. The network limits need `X-Real-IP` from the trusted reverse proxy, under the same rule as [correction reports](#correction-reports). Without a valid header only the limit of 100 per account and the 20 pending hashes apply, so one client can then block an account or fill the queue. If the site ever runs several web processes, move the counters to shared storage first.

## Sign-in methods and sessions

Under "Sign-in and security" in the account menu, every signed-in user can end all other sessions, set a new password, add and remove passkeys, and remove a Google link. An account without a password can set its first one there.

- Every change of a sign-in method, including a new Google link, needs a session that started in the last ten minutes, like account deletion. Ending other sessions does not.
- A new password ends all other sessions. Removing a passkey or the Google link does not.
- The last usable sign-in method cannot be removed. A Google link counts only while Google sign-in is enabled in the deployment.
- A new password has at least 12 characters and at most 72 bytes, because bcrypt ignores the rest. Older accounts with a longer password can still sign in.
- One account can change its password 10 times in 15 minutes.

A lost password cannot be reset yet, and an operator has no tool for it.

## Errors of drafts and decisions

The routes for drafts, change and submission decisions, parser logs and lifecycle and ticket proposals answer
a refused request with `{ "error": "...", "code": "..." }`. Clients must use the status or the code, because
the text can change.

| Status | Code                                                                              | Meaning                                           |
| ------ | --------------------------------------------------------------------------------- | ------------------------------------------------- |
| 400    | `invalid_json`                                                                    | The body is not valid JSON                        |
| 403    | `forbidden`                                                                       | This account may not make this decision           |
| 404    | `not_found`                                                                       | The draft or parser run does not exist            |
| 409    | `revision_conflict`, `already_decided`, `catalogue_conflict`, `concurrent_change` | Load the current state before you decide again    |
| 409    | `pause_proposal_conflict`                                                         | A pause proposal needs the present address        |
| 409    | `other_date_first`                                                                | Approve the other date of the same draft first    |
| 422    | `invalid_values`                                                                  | The submitted or the stored value is not accepted |
| 500    | `internal_error`                                                                  | See the server log                                |

An approval that ends as `CONFLICT` returns 409 with `"status": "CONFLICT"` instead of a code.
The session and origin checks answer 403 without a code. The proposal routes answer a malformed decision with
400 or 413 without a code, and 404 with the code `no_proposal` if there is nothing to review. A stored proposal
that does not match its proof is a 500.

A 500 answer never contains the cause. The log has one `admin_request_failed` entry with the operation, the
error type and code and the call sites. It leaves out the error message, which can quote submitted values.
The festival refresh and the recipe operations keep their own answers (502 and 500) and write the same entry.
A refresh also writes one for each source whose check stops with an unexpected error. The parser run only
says `failed`.

## Correction reports

Visitors can send a report from the main festival page, from every published edition page and from artist pages.

The separate correction queue uses the same allowlist and role checks. Its reports record the authenticated reviewer ID and decision timestamp in a single conditional update. Neither decision publishes catalogue data. Submitted evidence URLs are checked against existing official hosts and are never fetched by the application.

The festival submission and correction endpoints use the submission salt (or authentication secret) to derive a rate-limit bucket; they do not retain a raw address. Each endpoint accepts 5 entries per bucket and 100 in total per hour. The trusted reverse proxy must set or remove `X-Real-IP` and prevent direct access to the app port. `X-Forwarded-For` is not used, because the client can choose its first value. If `X-Real-IP` is missing or invalid, all visitors share a fallback bucket. The total limit applies regardless of proxy configuration.

## Review queue

The queue opens with the pending changes. The filter switches to conflicts or to the review history. Pending festival submissions come before approved and rejected ones. Both lists show 100 rows per page, and the numbers in the navigation count every pending row, not only the loaded page. A change or submission ignores further presses while its decision is being saved. After a decision the keyboard focus moves to the next pending card, or to the heading when the page has none left. In the reviews of paused editions and ticket categories it moves to the decided card. `GET /api/admin/` returns the newest 100 pending changes followed by the newest 100 decided ones; `queues` holds the totals.

The import agent [decides on the requests of visitors](festival-requests.md) itself. An editor can still decide on one here.

A submission from the [search for missing festivals](festival-suggestions.md) shows its country, genres, size, source and official page instead of notes. After its approval the form for a new festival starts with these values until a reviewer has saved a draft. The date and the numbers of the last search stand above the submissions.

A draft must name the current revision of its resource. Read it with `GET /api/admin/?resourceKind=festival&resourceKey=<slug>`, which returns `{ "revision": 0 }` for a resource without approved changes. The `resources` list of the full response is limited to the 100 latest changes.

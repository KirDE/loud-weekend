# Administrative access

Administrative access is deny-by-default and uses two independent server-side gates. The account email must be present in the protected `ADMIN_EMAILS` deployment allowlist, and its persisted database role must be `EDITOR` or `ADMIN`. The allowlist never grants privileges to a `USER` by itself. `EDITOR` may read the console, review changes, and save drafts, while only `ADMIN` may trigger refresh operations. The pages and every admin API route enforce both gates server-side for signed-in accounts. Every cookie-authenticated mutation, including logout, requires an exact same-origin `Origin` header before it may change session or database state, and every accepted administrative mutation records the authenticated session user in `AdminAuditEntry`.

Requests with a missing, opaque (`null`), malformed, path-bearing, or foreign `Origin` fail closed with 403. Password sign-in, registration and the request for a verification email apply the same check. Production-owned service routes use a separate bearer-token boundary and intentionally do not use the browser-origin guard; cookie-authenticated non-browser clients must send the configured application origin explicitly.

Role assignment is an operator-only database operation. From a trusted deployment shell with `DATABASE_URL` configured, run:

```sh
npm run admin:assign-role -- editor@example.com EDITOR --confirm
```

Use `USER` to revoke access. Review the target email and requested role before confirmation. The application exposes no public role-assignment endpoint.

After deployment, smoke-test `/admin` and `/api/admin` as anonymous, an allowlisted ordinary user, editor, and administrator accounts. Anonymous and ordinary-user requests must be denied, including when the ordinary user's email is allowlisted. Editors must be denied refresh with 403, and administrators must be able to trigger a refresh. Cross-origin mutation requests must return 403 for every role.

## Festival and link drafts

A saved draft records the current catalogue value of each changed field and the current edition.
The review queue shows that value as "Current". Approval publishes the draft only while the catalogue
still has this value and this edition. If an import or another review changed either of them, the approval
changes nothing in the catalogue and the change ends as `CONFLICT`. Queue the edit again to review it
against the newer value. A field that already has the drafted value is not a conflict.

Drafts that were saved without this record also end as `CONFLICT` on approval and must be queued again.

## Correction reports

The separate correction queue uses the same allowlist and role checks. Its reports record the authenticated reviewer ID and decision timestamp in a single conditional update. Neither decision publishes catalogue data. Submitted evidence URLs are checked against existing official hosts and are never fetched by the application.

The festival submission and correction endpoints use the submission salt (or authentication secret) to derive a rate-limit bucket; they do not retain a raw address. Each endpoint accepts 5 entries per bucket and 100 in total per hour. The trusted reverse proxy must set or remove `X-Real-IP` and prevent direct access to the app port. `X-Forwarded-For` is not used, because the client can choose its first value. If `X-Real-IP` is missing or invalid, all visitors share a fallback bucket. The total limit applies regardless of proxy configuration.

## Review queue

The queue opens with the pending changes. The filter switches to conflicts or to the review history. Pending festival submissions come before approved and rejected ones. Both lists show 100 rows per page, and the numbers in the navigation count every pending row, not only the loaded page. `GET /api/admin/` returns the newest 100 pending changes followed by the newest 100 decided ones; `queues` holds the totals.

A draft must name the current revision of its resource. Read it with `GET /api/admin/?resourceKind=festival&resourceKey=<slug>`, which returns `{ "revision": 0 }` for a resource without approved changes. The `resources` list of the full response is limited to the 100 latest changes.

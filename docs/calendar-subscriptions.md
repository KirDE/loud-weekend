# Private calendar subscriptions

The planner's one-time attendance download includes only editions marked Going
or Maybe that have calendar-eligible dates. Favoriting a festival keeps it in
the saved list but does not schedule it; Not going never adds it to a download.
The planner says when the download leaves out a marked festival without dates.
The season page names each marked festival that its download leaves out, with the
reason: no published dates, or an edition on hiatus.
Downloads and Google Calendar links name the country and introduce the official
website in the language of the page. The subscription feed has no page language
and keeps both in English.

## Published dates

An edition has published dates when its stored start date and, if known, its end
date are real calendar dates in the right order and belong to the edition year. A
start date alone counts as one day. Publication refuses other dates, and
`lib/festival-dates.ts` holds the check for pages. The guides, the season calendar,
the edition page, the share image, the festival page and the planner all follow this
rule. An edition on hiatus shows its notice instead of dates. Without dates, a page
says that we have no confirmed ones, not that the organizer has not announced any:
a source that we could not read looks the same in the catalogue.

A page never hides published dates because no `EditionProvenance` row supports them.
That evidence appears as a [source note](ingestion-persistence.md#source-notes-on-edition-pages).
The festival status describes the announced line-up, so an edition with the status
`tba` can have published dates.

## Subscription feed

From the signed-in planner, sync the plan and create a private subscription
URL. Add the URL as a subscription in a calendar application, rather than
importing it as a one-time download. The feed includes dated Going and Maybe
choices for the current edition of each festival. A choice counts only for the
edition it was made for: the original planner stores 2027 choices by festival
slug, every other season is stored by year and festival. A new season appears
in an existing subscription once its choices are synced; the link stays the
same. One feed reads at most 1,000 choices of the 2027 planner and 1,000 of all
other seasons. Local-only changes do not appear until synced.

The feed uses stable edition IDs and all-day, exclusive end dates per
[RFC 5545](https://www.rfc-editor.org/rfc/rfc5545.html). Published dates are
read when the client polls; use the client's normal polling interval (hourly
or less often where configurable). Actual refresh timing and deletion of old
local copies depend on the client.

The URL authorizes read access without sign-in. The server stores only a digest,
so the unredacted link is shown once, when created or replaced. Keep the URL
private. Replacing or revoking a link, or deleting its account, prevents future
fetches; it cannot erase an event previously downloaded by a client.

Apply the additive migration before starting the application. The release installer configures both `/api/calendar/feed` spellings to proxy
straight to the loopback app, bypassing Apache. Their access log is disabled,
request errors go to `/dev/null`, and proxy caching is off. The edge enforces
`private, no-store` and `no-referrer` even for upstream failures and omits
client-address forwarding. Other paths retain their existing logs. This is
installed on every release; a local webserver tweak would be overwritten.
Keep request tracing and analytics from recording these URLs as well. Verify
with a disposable canary that successful and failed feed requests leave no
key in the actual edge/backend logs before enabling the feature. To enable it,
set the GitHub Actions `production` environment variable
`CALENDAR_SUBSCRIPTIONS_ENABLED` to `1` and run the deployment. Without the
variable, every deployment turns subscriptions off. Disabled
installations cannot issue or fetch links, but logged-in owners can revoke
existing links. The
management endpoint is authenticated and no-store; the feed is private,
no-store and noindex. Do not add the feed to navigation or sitemaps. Application
rollback makes the endpoint unavailable without deleting subscription records.

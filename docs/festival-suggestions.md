# Suggest missing festivals

[`find-missing-festivals.ts`](../scripts/find-missing-festivals.ts) looks for European rock, metal and punk festivals
that the catalogue does not have. A festival with a coming edition becomes a pending entry of the
[review queue](admin-access.md#review-queue). A person decides on it and then
[brings the festival online](festival-onboarding.md#start-from-a-suggestion). The search never approves or publishes
anything and never creates a source. It has no schedule: it runs only when somebody starts it.

## Run it

Use the authorized shell of the host and the function `maintain` of the
[import agent](import-conflict-agent.md#remove-the-cause-of-a-case). Start with a dry run. It sends the same requests
and prints the same report, but it writes nothing to the database.

```bash
maintain scripts/find-missing-festivals.ts --dry-run
maintain scripts/find-missing-festivals.ts
```

In the report `counts` has the number of festivals for each outcome, and `festivals` lists them all. `match` is the
slug of the known festival, the reference of the submission or, for a new festival in a dry run, its entry in Wikidata.
Keep the references private. The numbers of the last real run and the last look at each official page stay in the
`OperationalState` row `festival-suggestions`. The review queue shows the date and the numbers above the submissions.

If Wikidata does not answer, the command ends with exit code 1, names the reason, for example `wikidata_http_429`, and
stores nothing. It does not try again by itself. Start it again later.

## Outcomes

Each festival gets the first outcome that fits:

| Outcome | Meaning |
| --- | --- |
| `ended` | Wikidata gives an end. |
| `noOfficialSite` | Wikidata gives no official address, only one with a query or on a social network, or different sites. |
| `known` | The catalogue has the festival. |
| `waiting` | A submission of the festival waits for its review or for its publication. |
| `rejected` | A submission of the festival was rejected. |
| `belowThreshold` | Wikidata gives fewer than 10,000 visitors. An unknown size does not exclude a festival. |
| `silent` | The official page names no coming edition. |
| `unreadable` | `robots.txt` forbids the page, it leads to another site or to an address with a query, or it gives no usable answer, for example one that does not fit into a suggestion. |
| `new` | The official page names a coming edition, so the festival is a new suggestion. |
| `deferred` | The official page is due, but the run reached a limit. The next run goes on with it. |

A festival is known, waiting or rejected if its domain, its name or one of its other names is the same, whatever the
year. This is the [duplicate search](festival-onboarding.md#duplicates) of the onboarding. A visitor can enter any name
in the public form, so these submissions count only by their address.

A rejection is final: the search never suggests the festival again. If only the coming edition is still unclear, leave
the suggestion pending.

## Limits

- Only one run at a time. A dry run does not wait for another run. A run that has lost its lease ends with exit
  code 1 and `Operational state lease lost`. It keeps the suggestions stored until then and adds no others.
- At most 20 suggestions wait for a review. A full queue stops the search until somebody decides. The hourly limit of
  the public form counts the suggestions too, so check it before you raise this number.
- At most 100 official pages in a run, one after the other, and no new page after one hour. Festivals without a
  check come first, starting with the largest known size. A page without a coming edition is read again after 60 days.
  This counts for its address: a second festival with the same address gets the same outcome, and a corrected address
  in Wikidata is read in the next run. The 60 days also go on while Wikidata does not list the festival.

## Wikidata

One query asks for rock festivals, and for music festivals with a genre of rock, metal or punk, in the countries of
Europe. Items for the edition of a single year do not count. The search reads these facts and guesses none of them:

| Fact | Rule |
| --- | --- |
| Name | The label for all languages, then the English one, then the most common one. |
| Other names | All other labels and aliases with Latin, Cyrillic or Greek letters. A suggestion keeps the ten most common ones. |
| Country | All European countries of the item. If there are several, the suggestion names them, and the reviewer enters the right one. |
| Size | The attendance or the visitors per year with the newest date, or the largest value if none has a date. Without a value the size is unknown. |

The statements are [CC0](https://www.wikidata.org/wiki/Wikidata:Licensing). The search uses
[version 2](https://www.wikidata.org/wiki/Wikidata:SPARQL_query_service/API) of the query service, because version 1
ends in June 2027. A query has 60 seconds, and a client may send about 4 queries a second and 240 a minute. Requests
need a [User-Agent with a contact](https://foundation.wikimedia.org/wiki/Policy:Wikimedia_Foundation_User-Agent_Policy),
and the search sends the one of the importer. These terms were read on 2026-12-31. Read them again before you use the
source in another way.

## Official page

Wikidata keeps festivals that ended years ago, so the search looks once at the official home page. It reads
`robots.txt` first and follows at most three redirects, only with HTTPS and only
on the same site, not on a subdomain: the review accepts no evidence from there. It has no cookies,
runs no scripts and never tries again after a refusal.

A suggestion needs one of these on the page. Both are hints for the reviewer and never catalogue facts:

- The [announcement reader](../lib/ingestion/next-edition-announcement.ts) finds dates of this or the next year that are
  not over. The suggestion keeps the dates and their text.
- The title or the visible text names the year. This year counts only until 30 June and not if its dates are over,
  because then it usually describes the past edition. Navigation and footer do not count.

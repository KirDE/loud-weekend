# Loud Weekend product status

Checked against [loudweekend.eu](https://loudweekend.eu) on 27 December 2026. This page says what a visitor can do
today, what is missing and which issue tracks it. The site is a proof of concept.

Numbers of festivals, artists, line-ups and tickets change every day and are not copied here. The site shows them on
[Data quality](https://loudweekend.eu/en/data-quality/). The running version is in
[`/api/health/deployment/`](https://loudweekend.eu/api/health/deployment/).

## Purpose

Loud Weekend helps people to find and plan European rock and metal festivals in English, German and Russian. Facts
come from official sources and keep their evidence. Unclear or destructive changes wait for a review. User data stays
private.

## The original plan

| Requirement                                                                                              | State                                                            | Missing                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| [#1](https://github.com/KirDE/loud-weekend/issues/1) Import and safe publication                         | Works                                                            | [Withdrawn acts](https://github.com/KirDE/loud-weekend/issues/1188), [short line-ups](https://github.com/KirDE/loud-weekend/issues/1110)      |
| [#2](https://github.com/KirDE/loud-weekend/issues/2) Festival playlists on Spotify and YouTube Music     | Works. The daily quota of YouTube limits new lists               | [Some festivals have none](https://github.com/KirDE/loud-weekend/issues/1117)                                                                 |
| [#3](https://github.com/KirDE/loud-weekend/issues/3) Artist pages                                        | Partly. Names, genres, origin, links, songs and appearances work | [Pictures and biographies](https://github.com/KirDE/loud-weekend/issues/1112), [set lists](https://github.com/KirDE/loud-weekend/issues/1114) |
| [#4](https://github.com/KirDE/loud-weekend/issues/4) Calendar, map, filters, comparison and timetable    | Works, except that no edition has a stage timetable              | [Days and stages](https://github.com/KirDE/loud-weekend/issues/1127)                                                                          |
| [#5](https://github.com/KirDE/loud-weekend/issues/5) Favourites and planning without an account          | Works                                                            | –                                                                                                                                             |
| [#6](https://github.com/KirDE/loud-weekend/issues/6) Accounts and synchronization                        | Works                                                            | [Lost access and passkeys](https://github.com/KirDE/loud-weekend/issues/1194)                                                                 |
| [#7](https://github.com/KirDE/loud-weekend/issues/7) Notifications                                       | Settings and events work, but **nothing is delivered**           | [Provider](https://github.com/KirDE/loud-weekend/issues/40), [Web Push](https://github.com/KirDE/loud-weekend/issues/1128)                    |
| [#8](https://github.com/KirDE/loud-weekend/issues/8) Administration                                      | Works                                                            | [Operator pages](https://github.com/KirDE/loud-weekend/issues/892)                                                                            |
| [#9](https://github.com/KirDE/loud-weekend/issues/9) Archive, offline use, search engines, accessibility | Works                                                            | [Directories](https://github.com/KirDE/loud-weekend/issues/1135), [indexing](https://github.com/KirDE/loud-weekend/issues/827)                |

Later wishes are in the [roadmap](https://github.com/KirDE/loud-weekend/issues/1140), for example
[recommendations from liked songs](https://github.com/KirDE/loud-weekend/issues/1142),
[ticket categories](https://github.com/KirDE/loud-weekend/issues/446),
[travel information](https://github.com/KirDE/loud-weekend/issues/463) and
[more festivals](https://github.com/KirDE/loud-weekend/issues/1125).

## What works

**Find.** Festivals as cards, on a map, by country and month, and per edition. Filters for text, date, genre, country,
distance and tickets. A comparison of festivals. An archive of past editions, and a list of recent announcements. A
festival on a pause says so and names the year of its return.

**Decide.** Dates, place, line-up, ticket state, official links and, where a source confirms them, camping and arrival.
An unknown fact is shown as unknown.

**Listen.** Festival playlists on Spotify and YouTube Music, the checked songs of an act on its page, and an own
playlist from selected acts.

**Plan.** Favourites, collections and plans in the browser. With an account they are synchronized between devices.
Calendar export and subscription, shared links that expire, group trips, and offline use of the saved catalogue.

**Take part.** Submit a festival or report an error. Both go to a review.

**Operate.** Every source runs a [program that is stored in PostgreSQL](ingestion-persistence.md). The release has no
parser of its own. A second program checks each result. Additive changes are published, others wait for a decision by
an administrator or the [import agent](import-conflict-agent.md). Every decision is audited. Each release is
[checked before and after it goes live](production-deployment.md), and the database is
[backed up daily](production-deployment.md#daily-database-backup).

## Waiting for the owner

- [#430](https://github.com/KirDE/loud-weekend/issues/430): legal notice and privacy text. Both pages answer 404 until
  the texts are approved.
- [#40](https://github.com/KirDE/loud-weekend/issues/40): an account for e-mail delivery and a Telegram bot.
- [#184](https://github.com/KirDE/loud-weekend/issues/184): credentials for the Google sign-in.
- [#1114](https://github.com/KirDE/loud-weekend/issues/1114): the set list job is installed but switched off until the
  use of setlist.fm data is settled.

## Keep this page true

Change a line only after the behaviour was checked on the site. A merged pull request, a closed issue or HTTP 200 is no
proof. Remove an outdated sentence instead of adding a newer one next to it.

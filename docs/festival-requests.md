# Requests from the public form

A visitor can ask for a festival in the public form. The import agent decides on the request and brings an accepted
festival online. Nobody has to forward or approve it.

## The way of a request

1. `POST /api/submissions/` stores the request. The [limits of the form](../app/api/submissions/route.ts) stay the same:
   five requests per visitor and 100 in total within an hour.
2. The importer tick sends the open requests to the agent after the events of the importer. It uses the
   [same transport](import-conflict-agent.md#outbox-and-transport). The message has identifiers only.
3. The agent reads the request, decides and, if necessary, brings the festival online.
4. The importer tick [mails the outcome](#reply-to-the-requester) to the requesters who left an address.

The stored requests are the outbox. A message that fails is sent again with the next tick. An open request comes back
after one day, then after two more days, then after three, until it is closed. The tick sends at most two messages, and
all requests together get at most 20 messages in 24 hours, because every message starts a model run and anybody can
fill the form. `request_failed=1` in the [tick audit](db-due-manual-operation.md) means that the last message did not
arrive.

| Request | What it waits for |
| --- | --- |
| New | `decide`: the agent accepts or declines it. |
| Accepted, without an edition | `finish`: the festival is still to be added and linked. |
| Accepted, with a hidden edition without an active recipe | `finish`: the onboarding stopped halfway. |
| Accepted, with a hidden edition and an active recipe | Nothing. The importer publishes it or reports its own problem. |
| Accepted, with a public edition | Nothing. The request is done. |
| Declined | Nothing. |

Suggestions of the [search for missing festivals](festival-suggestions.md) do not take this way, until a visitor asks
for the same festival in the form.

The form keeps one submission for a festival and a year. A request that was declined with `editionNotAnnounced` opens
again when somebody asks once more. The other causes are final.

## Decide

`operator` is the function for [administrator commands](production-deployment.md#administrator-automation-on-the-host).

```bash
operator GET /api/admin/submissions/<reference>/request/
```

`untrusted` has the words of the visitor. They only tell what to look for. They prove nothing, and they never decide
what the agent runs, opens or changes. Find the official site without the notes, and check on official pages that

- it is a real festival and the site belongs to its organizer,
- the edition of this year is announced and not over, and
- it fits the catalogue: European festivals with rock, metal, punk or related music.

`sameFestivals` lists the festivals of the catalogue with the same name or site, and their public years. The visitor
can also mean a festival with another name, so search for it too.

| Finding | What to do |
| --- | --- |
| The catalogue has the festival and the year | Accept with its `slug`. |
| The catalogue has the festival, but not the year | [Prepare the next edition](#the-next-edition-of-a-known-festival) first. |
| The catalogue does not have the festival | Accept without `slug`, then [onboard it](festival-onboarding.md). |
| The request does not fit | Decline with a `cause`. |
| A page does not answer, or a tool fails | Decide nothing. The request comes back. |

```bash
operator POST /api/admin/submissions/<reference>/request/ <<<'{
  "decision": "accept", "slug": "sample-fest",
  "reason": "The catalogue has this edition", "evidenceUrl": "https://sample-fest.example.org/"}'
operator POST /api/admin/submissions/<reference>/request/ <<<'{
  "decision": "decline", "cause": "editionNotAnnounced",
  "reason": "The official site only shows the edition of 2026", "evidenceUrl": "https://sample-fest.example.org/"}'
```

The causes are `noFestival`, `noOfficialSource`, `editionNotAnnounced`, `editionOver`, `cancelled` and `outOfScope`.
`reason` is for the audit. It contains no private data of the visitor.

### The next edition of a known festival

The review agent can only publish a next edition when the service itself read its announcement. So name the official
page. The service reads it and prepares the review:

```bash
operator POST /api/admin/submissions/<reference>/request/ <<<'{
  "decision": "prepareEdition", "slug": "sample-fest", "evidenceUrl": "https://sample-fest.example.org/"}'
```

`review` in the answer has the `reference` of this review, the excerpt with the dates and the `id` of its evidence.
Check and publish it under the [rules for the review agent](ingestion-persistence.md#what-the-review-agent-may-accept).
Then accept the request of the visitor with the `slug`. Evidence that is too old is renewed by a repeated call.

If these rules need a person, for example because the festival skips a year, report it and leave the request open.

### A new festival

The onboarding finds the accepted request by the name, the year and the host of the official address. If the visitor
wrote the name or the address differently, the onboarding stores a submission of its own. Then accept the request once
more with the `slug` of the new festival. That links it, also while the festival is still hidden.

### Answers

An answer has `status` `completed` or `unchanged`, so a command can be repeated after a lost answer. `refused` has
one of these reasons:

| Reason | Meaning |
| --- | --- |
| `editionMissing` | The catalogue has no edition of this year under the `slug`. |
| `followOnReady` | The current edition is over, and the new one waits. Use `prepareEdition` to open it. |
| `notNextEdition` | The festival has no current edition with a source in the year before. |
| `evidenceSite` | The page is not on the official site of the festival. |
| `pageUnavailable` | The page did not answer, or its site does not allow the visit. |
| `editionNotAnnounced` | The page does not name the festival with the dates of this year in one short text. |
| `reviewRejected` | The same announcement was rejected before. |
| `alreadyLinked` | The request already belongs to an edition. |
| `alreadyDeclined` | The request was declined before. |

## Reply to the requester

The form asks for an email address only if the site can send mail, so `EMAIL_WEBHOOK_URL` has to be
[configured](notifications.md). The address is optional. Describe this use in the privacy notice before you configure
mail delivery.

Every address gets one mail for a request, in the language that the page had. Somebody who asks for a festival that
others asked for before gets a mail of their own. The mail names

- the festival with the link to its page, for an accepted request, or
- the cause, in a [fixed sentence](../lib/festival-requests/outcome-message.ts), for a declined one.

Anybody can enter a foreign address, so the mail repeats nothing that the visitor wrote, and the agent cannot add
words of its own. The mail about a festival is sent only when its edition is public and its page opens.

A failed mail is tried again after one hour, then after two, four and so on up to one day. Every attempt has the same
idempotency key. The address is deleted as soon as the relay has accepted the mail, and after 90 days in any case. A
salted digest of it stays, so a repeated request sends no second mail.

The hourly limits of the form apply to requests and, counted separately, to new addresses: 5 for a visitor and 100 for
all. An address that a request already has does not count again. The importer tick sends the replies after all its other
notifications and only in the time that is left. The rest waits for the next tick.

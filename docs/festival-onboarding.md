# Bring a new festival online

One operation takes a festival from its official address to an active source with a verified recipe.
It runs the existing administrator steps in order: evidence, submission, festival, source, recipe draft,
source scope and selection. Each step keeps its own rules, commits on its own and writes its own audit entry.

The festival stays hidden until the importer publishes its first observation. Until then no page, list,
sitemap, feed or shared plan shows it. The first publication makes the edition current, with its facts.

Use it for a festival that the catalogue does not have. The [search for missing festivals](festival-suggestions.md)
suggests such festivals. Another edition of a known festival goes through the follow-on review of its submission.

## Before you start

- Open the official site yourself. The address has to belong to the organizer.
- Copy one passage that names the festival, the year and the country. The country has to stand there in its
  basic form, in English, German, Russian or a language of the country: `Eesti`, but not `Eestis`.
  A usual short name such as `UK` or `ČR` also counts, written exactly like this. A country code counts only
  as `"addressCountry":"DE"`, quoted from the event data in the HTML of the page.
  Add the city if the recipe reads it, because the importer never changes a city without a review.
  The operation compares this passage with the request. It does not read `evidenceUrl`, so whoever sends
  the request answers for the passage.
- Write a [stored program](ingestion-persistence.md#administrator-recipe-api) with a separate verifier for
  the page. The page has to prove the first and the last day of the edition. A recipe that reads the city
  cannot set `maxBytes` for a required page.

## Start from a suggestion

A festival from the [search for missing festivals](festival-suggestions.md) already has the identity for the request.
Approve the suggestion in the review queue first, otherwise the answer is `submissionPending`. Then find its audit
entry `FESTIVAL_SUGGESTED` in the answer of
[`operator GET /api/admin/`](production-deployment.md#administrator-automation-on-the-host) and copy `detail.festival`
and `detail.editionYear` into the request unchanged. Add `evidenceUrl`, `excerpt`, the source and the recipe. If
`detail.countryCodes` has several countries, also add the right one as `countryCode`. The page and its text in
`detail.edition` can serve as evidence if they name the festival, the year and the country.

The key of the agent cannot read the queue. Whoever approves the suggestion passes this entry on.

## Example

The page `https://sample-fest.example.org/` of an invented festival:

```html
<link rel="canonical" href="https://sample-fest.example.org/">
<h1>Sample Fest 2027</h1>
<p>08.–10. July in Sample Town</p>
<time datetime="2027-07-08">Start</time>
<time datetime="2027-07-10">End</time>
<b class="city">Sample Town</b>
```

`parser.js` returns the candidate:

```js
function parse({ editionYear, documents: [page] }) {
  const html = cheerio.load(page.body);
  const [startDate, endDate] = html("time").toArray().map((day) => html(day).attr("datetime"));
  const facts = { startDate, endDate, city: html(".city").text(), status: "confirmed" };
  const evidence = { sourceUrl: page.url, observedAt: page.observedAt };
  return {
    candidate: {
      schemaVersion: 1,
      festivalSlug: "sample-fest",
      sourceUrl: page.url,
      fetchedAt: page.observedAt,
      observedEditionYears: [editionYear],
      evidence: Object.keys(facts).map((field) => ({ field, ...evidence })),
      warnings: html(".notice").length ? ["Check the notice"] : [],
      ...facts,
    },
  };
}
```

`verifier.js` proves the same facts from other places of the page:

```js
function parse({ documents: [page] }) {
  const line = /<h1>.* (\d{4})<\/h1>\s*<p>(\d\d)\.–(\d\d)\. July in ([^<]+)</;
  const [, year, first, last, city] = line.exec(page.body);
  const day = (value) => `${year}-07-${value}`;
  const facts = { startDate: day(first), endDate: day(last), city, status: "confirmed" };
  return {
    status: "confirmed",
    editionYear: Number(year),
    documents: [{ role: page.stepId, url: page.url, observedAt: page.observedAt }],
    requiredFields: ["startDate", "endDate", "status"],
    warnings: page.body.includes('class="notice"') ? ["Check the notice"] : [],
    claims: Object.entries(facts).map(([field, value]) => ({
      field,
      value,
      role: page.stepId,
      excerpt: value,
    })),
  };
}
```

`festival.json` holds the rest of the request:

```json
{
  "operation": "onboardFestival",
  "festival": {
    "slug": "sample-fest",
    "name": "Sample Fest",
    "aliases": ["Sample Open Air"],
    "countryCode": "DE",
    "city": "Sample Town",
    "officialUrl": "https://sample-fest.example.org/",
    "evidenceUrl": "https://sample-fest.example.org/news/",
    "excerpt": "Sample Fest 2027 takes place in Sample Town, Germany"
  },
  "editionYear": 2027,
  "source": { "url": "https://sample-fest.example.org/", "refreshPolicy": "daily" },
  "recipe": {
    "binding": {
      "version": 1,
      "bindingId": "sample-fest",
      "revision": 1,
      "editionYear": 2027,
      "origin": "https://sample-fest.example.org",
      "entryPath": "/",
      "documentPaths": ["/"]
    },
    "recipe": {
      "version": 2,
      "recipeId": "sample-fest",
      "revision": 1,
      "engine": "quickjs-wasm-v1"
    },
    "documentRoles": {
      "startDate": "entry",
      "endDate": "entry",
      "city": "entry",
      "status": "entry"
    },
    "completeCandidate": { "requiredFields": ["startDate", "endDate", "status"] }
  },
  "reason": "The organizer announced the 2027 edition"
}
```

An agent sends it with the [onboarding key](#key-of-the-agent):

```sh
jq --rawfile source parser.js --rawfile verification verifier.js \
  '.recipe.recipe += { source: $source, verification: $verification }' festival.json |
  ssh -i ~/.ssh/loud-weekend-onboarding festival-radar-onboarding@web-host.example festival-onboarding
```

An administrator can send the same JSON to `POST /api/admin/importer-recipes/` with a current session, or
through the [operator on the host](production-deployment.md#administrator-automation-on-the-host).

`documentRoles` names every field that the recipe may publish and the document that proves it.
`completeCandidate` has the rules of the
[candidate selection](ingestion-persistence.md#administrator-recipe-api). `aliases` lists other names of the
festival. They only help to find duplicates. Add `"firstOfCountry": true` to `festival` to confirm the country code
if the catalogue has no festival of this country yet.

## Result

```json
{
  "status": "completed",
  "visibility": "hidden",
  "festivalSlug": "sample-fest",
  "revision": 1,
  "generation": 1,
  "nextRunAt": "2027-01-02T10:00:00.000Z",
  "lastAttemptAt": null,
  "lastError": null,
  "reviewPending": false
}
```

The answer also has `editionId`, `sourceId` and `auditId`. Until the year of the edition is over you can repeat
the same request at any time:

- After a lost answer or an error it continues after the last stored step.
- `status: "unchanged"` means that nothing is left to do. A repeated call never selects another recipe, and it
  refuses another page of the site as soon as one page has a recipe.
- `visibility` changes to `public` after the first publication.

The first scheduled check follows one regular cadence after the source was registered, and nothing brings it
forward while the festival is hidden. So use the `refreshPolicy` `daily` for a new festival. A verified
observation without warnings or conflicts is published by the
[usual policy](ingestion-persistence.md). `lastError` shows a failed check and `reviewPending` an
observation that waits for a decision. Both leave the festival hidden and use the usual
[repair and review events](import-conflict-agent.md).

If a call stops between the source and its recipe, the next one may use a corrected page. The first source then
stays enabled without a recipe and counts in `unknownParserKeys` of the [importer health](ingestion-health.md).
An administrator can [retire](ingestion-persistence.md#administrator-recipe-api) it with `retireSource`.

One case needs an administrator. A [revision](openclaw-lineup-review.md#judge-and-correct-an-observation) of a
recipe with a line-up sets `reviewLineupChanges`. The approval of added artists needs published dates, and a
hidden festival has none. The review event of its first observation can then only record a hold. Stop the source
with `select` and `target: null`. Then select the corrected recipe with a scope without `reviewLineupChanges`.

## Logo

Send the logo as soon as the festival is stored, also while it is hidden: see
[Publish a logo](db-logo-serving.md#publish-a-logo). Without one the pages show the initials, and the playlists
keep the cover of the provider.

## Refusals

A refusal has `status: "refused"`, a `reason` and often a `detail`. The table follows the order of the checks,
with two exceptions: a second page and a source that an administrator stopped are refused before the page is read.
The reasons from `invalidRequest` to `needsReview` come before the first write. A later one can leave a hidden
festival, and the next call continues with it.

| Reason | Meaning and next step |
| --- | --- |
| `invalidRequest` | The request does not have this form or is too large. |
| `invalidRecipe` | The binding, the recipe, the roles or the required fields are not valid, or the verifier is missing. |
| `wrongEdition` | The recipe and the request name different years, or the year is over. |
| `wrongSource` | The recipe starts at another page than `source.url`, or the page is not on the official host. |
| `submissionPending` | A visitor or the search for missing festivals sent the same festival. [Decide on the request](festival-requests.md#decide) first. |
| `submissionRejected` | The submission of an earlier request or of the search was rejected. Do not send it again. |
| `evidenceSite` | `evidenceUrl` or the visitor's address is not on the official site. |
| `evidenceName`, `evidenceEdition`, `evidenceCity`, `evidenceCountry` | The excerpt does not contain this fact. |
| `unknownCountry` | The catalogue has no festival of this country. Check the code, then set `firstOfCountry`. |
| `duplicateFestival` | The catalogue has the domain, the name or an alias. `detail` names the festivals. |
| `identityChanged` | The first call for this name and host had another slug, country, city or address. Repeat it. |
| `pageUnavailable` | The page could not be collected. `originBusy` and `originPaused` pass by themselves. |
| `recipeFailed` | The program stopped with an error on the current page. |
| `recipeUnproven` | The verifier does not confirm the candidate, for example for another edition. |
| `needsReview` | The page raises a warning, has no dates, or names another city than the request. |
| `sourceConflict` | The page is registered with other settings, or a review already published this edition. |
| `sourceConflict` with an address | That other page has or had a recipe. Only an administrator can change the page. |
| `draftConflict` | This draft revision has other content. Send the corrected recipe with newer revisions. |
| `selectionRefused` | The selection rules refused the recipe, or an administrator stopped this source. |
| `concurrentChange` | Another request changed the same data. Repeat the request. |
| `operationFailed` | The server stopped with an error, perhaps after a stored step. Repeat the same request. |

A rejected entry of the public form does not stop the operation. An editor may have rejected only its incomplete
data. The operation then records a submission of its own, and the first audit entry of this submission names the
rejected one as `rejectedSubmission`.

The relay of the key names `invalidRequest` and `operationFailed`. The route itself answers these two with an
HTTP error and an `error` text. If `operationFailed` stays, an administrator has to find the cause. An
account without administrator rights gets 403 and stores nothing.

The relay can also end with exit code 1 and only `Onboarding request rejected or temporarily unavailable`.
Then the input was not a request for this operation, the automation administrator is disabled, a release is
being installed or the answer took too long. Check the input and repeat the same request later.

## Duplicates

The search ignores accents, spaces, a year and the word "festival" in names. In addresses it compares the host
without `www`, whatever the path, because another path can be another language of the same site. A direct
subdomain counts too. So a repeated request with a new name or a new domain finds the festival of the first call.

The search has no override:

- A real second festival on the domain of a known one needs a person who compares them. An administrator adds it
  through the review of its submission. There the address counts only if one lies below the other. The edition is
  then public at once, and the importer cannot use it yet.
- A new festival with the name of another one cannot be added yet, not even in another country.

## Key of the agent

The key opens this operation and nothing else. The host runs it as `loud-weekend-automation`, and the audit
labels the approval of the submission and the finished operation with `festival-onboarding`. The relay sets this
label and rejects a request that already has it. The recipe API accepts it from every administrator, so
`actorId` proves who acted. No personal session is involved. The automation administrator has to be enabled.

Install the launcher from the reviewed release:

```sh
install -o root -g root -m 0755 scripts/deploy/festival-onboarding-ssh \
  /usr/local/libexec/festival-radar/festival-onboarding-ssh
useradd --system --no-create-home --home-dir /var/lib/festival-radar-onboarding \
  --shell /bin/bash festival-radar-onboarding
install -d -o root -g root -m 0755 /var/lib/festival-radar-onboarding \
  /var/lib/festival-radar-onboarding/.ssh
```

Put the public key of the agent into the root-owned `.ssh/authorized_keys`, mode 0644, with this prefix:

```text
restrict,command="/usr/local/libexec/festival-radar/festival-onboarding-ssh" ssh-ed25519 <onboarding-key>
```

Check this line with `visudo -cf` and install it as root-owned
`/etc/sudoers.d/festival-radar-onboarding`, mode 0440:

```text
festival-radar-onboarding ALL=(root) NOPASSWD: /usr/local/libexec/festival-radar/festival-onboarding-ssh ""
```

To test the key, send `{"operation":"selection"}`. The relay has to reject it. Remove the line from
`authorized_keys` to withdraw the access.

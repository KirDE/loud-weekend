import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { verifySealedComposedProgramCandidate } from "../lib/ingestion/recipe-program/candidate-composed-evidence.ts";
import { programCandidateEvidenceAuthority } from "../lib/ingestion/recipe-program/candidate-evidence.ts";
import { RECIPE_PROGRAM_ENGINE, runRecipeProgram } from "../lib/ingestion/recipe-program/runner.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";
import { programCaptureInput } from "../lib/ingestion/recipes/program-captures.ts";
import { recipeBinding } from "../lib/ingestion/recipes/schema.ts";
import { prepareProgramCaptureSet } from "../lib/ingestion/recipes/sealed-replay.ts";
import { proposedCandidate } from "./support/proposed-candidate.ts";

const time = Date.parse("2026-10-29T10:00:00.000Z");
const at = (delta) => new Date(time + delta).toISOString();
const origin = "https://tuska.fi";
const editionYear = 2027;
const checkedAt = at(60000);
const expiry = at(86400000);
const locales = {
  fi: {
    entryPath: "/",
    ticketPath: "/liput/",
    prefix: "/tuska-",
    title: "Uutiset",
    newsPath: "/tuska-2027-lisaa-bandeja-soittopaivat-julki-ja-kaikki-liput-myyntiin/",
    weekdays: [
      "Sunnuntai",
      "Maanantai",
      "Tiistai",
      "Keskiviikko",
      "Torstai",
      "Perjantai",
      "Lauantai",
    ],
    firstLine: "Vahvistuneet Tuska {year} -esiintyjät esiintymispäivittäin:",
    endPrefix: "Tarkat soittoaikataulut",
    ticketsHeading: "Liput vuoden {year} Tuskaan",
    saleText: "Kaikki lipputyypit vuoden {year} Tuskaan ovat nyt myynnissä!",
    soldText: "Tuska {year} on loppuunmyyty!",
    cardSoldText: "Loppuunmyyty",
    ticketName: "3 PÄIVÄÄ",
    ticketDays: "PE-SU",
    sellerSuffix: "lippuja",
  },
  en: {
    entryPath: "/en/",
    ticketPath: "/en/tickets/",
    prefix: "/en/tuska-",
    title: "News",
    newsPath: "/en/tuska-2027-more-bands-announced-daily-lineup-revealed-and-all-tickets-on-sale/",
    weekdays: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
    firstLine: "Confirmed Artists for Tuska {year} according to the show day",
    endPrefix: "Exact show times",
    ticketsHeading: "Tickets to Tuska {year}",
    saleText: "All tickets for Tuska {year} are now on sale!",
    soldText: "Tuska {year} is sold out!",
    cardSoldText: "Sold out",
    ticketName: "3 DAYS",
    ticketDays: "FRI-SUN",
    sellerSuffix: "tickets",
  },
};

const facts = {
  startDate: "2027-07-02",
  endDate: "2027-07-04",
  headliners: ["Children Of Bodom", "Judas Priest", "Lorna Shore"],
  lineup: [
    "Heaven Shall Burn",
    "Stratovarius",
    "Smash Into Pieces",
    "Guilt Trip",
    "Gaerea",
    "Fox Lake",
    "Conan",
    "The Baboon Show",
    "Sinizter",
    "I Prevail",
    "Turmion Kätilöt",
    "Danko Jones",
    "Kanonenfieber",
    "Speed",
    "Tukkanuotta",
    "Atlas",
    "Celestial Sanctuary",
    "Green Lung",
    "Avralize",
    "Split Dogs",
    "Orbit Culture",
    "The Devil Wears Prada",
    "Paradise Lost",
    "Fit For A King",
    "Cenobia",
    "SUN",
  ],
  status: "partial",
  ticketStatus: "available",
  artistListMode: "additive",
  lineupScope: "announcement",
};

async function fixture(language = "fi") {
  const local = locales[language];
  const bodies = await Promise.all(
    [local.entryPath, local.newsPath, local.ticketPath].map(async (path, index) => {
      const file = ["home", "news", "tickets"][index];
      const body = await readFile(
        new URL(
          `./fixtures/official-markup/tuska-${file}-${language}-20261029.html`,
          import.meta.url,
        ),
        "utf8",
      );
      const url = origin + path;
      // The archived homepage fixture retains only title and discovery markup.
      const homepage =
        index === 0
          ? `<link rel="canonical" href="${url}">${body.replace("<section", '<div id="content"><section')}</div>`
          : body;
      return { url, format: "html", body: homepage, observedAt: at(index * 1000) };
    }),
  );
  const [entry, news, tickets] = bodies;
  const sourceUrl = entry.url;
  const festivalSlug = "tuska";
  const candidate = proposedCandidate(
    { festivalSlug, editionYear, url: sourceUrl },
    entry.observedAt,
    { ...facts, ticketsUrl: tickets.url },
  );
  for (const item of candidate.evidence) {
    if (["headliners", "lineup", "status"].includes(item.field)) item.sourceUrl = news.url;
    if (item.field.startsWith("ticket")) item.sourceUrl = tickets.url;
  }
  const binding = recipeBinding.parse({
    version: 1,
    bindingId: `composed-${language}`,
    revision: 1,
    editionYear,
    origin,
    entryPath: local.entryPath,
    documentPaths: [local.entryPath, local.ticketPath],
    linkedHtml: {
      children: [
        {
          kind: "firstEditionLink",
          role: "news",
          selector: ".card-link-overlay",
          scope: { selector: ".block-article-highlights", heading: "h2", text: local.title },
          pathPrefixes: [local.prefix + "{year}-"],
        },
        {
          kind: "pinnedLink",
          role: "admission",
          selector: "nav > a",
          targetPath: local.ticketPath,
        },
      ],
    },
  });
  const authority = {
    sourceUrl,
    festivalSlug,
    editionYear,
    allowedFields: [
      "startDate",
      "endDate",
      "headliners",
      "lineup",
      "status",
      "ticketsUrl",
      "ticketStatus",
    ],
    evidenceAuthority: {
      composedHtml: {
        homepageDateScope: "#content",
        titlePrefix: "Tuska Festival - ",
        lineup: {
          role: "news",
          section: ".block-content-wrapper",
          title: ".wp-block-heading",
          titlePrefix: "Tuska {year}:",
          paragraphs: ".wp-block-paragraph",
          firstLine: local.firstLine,
          endPrefix: local.endPrefix,
          weekdays: local.weekdays,
        },
        admission: {
          role: "admission",
          section: ".block-ticket-info",
          title: { selector: ".ticket-info__title", text: local.ticketsHeading },
          lead: {
            selector: ".ticket-info__lead",
            available: local.saleText,
            soldOut: local.soldText,
          },
          cards: ".ticket-info__ticket",
          productGroup: {
            selector: ".ticket-info__group-panel",
            label: { selector: ".ticket-info__group-label", text: local.ticketName },
          },
          soldOutCardText: [local.cardSoldText],
          product: { selector: ".ticket-info__ticket-name", text: local.ticketName },
          duration: { selector: ".ticket-info__ticket-short", text: local.ticketDays },
          seller: {
            checkoutScope: ".ticket-info__ticket-links",
            selector: ".ticket-info__ticket-link",
            text: "Tiketti",
            url: `https://www.tiketti.fi/tuska-festival-2027-suvilahti-helsinki-${local.sellerSuffix}/119147`,
          },
        },
      },
    },
  };
  return { binding, authority, bodies, candidate, local };
}

async function seal(
  { binding, bodies, candidate },
  outcome = { status: "candidate", diagnostic: false },
) {
  const recipe = {
    version: 2,
    recipeId: binding.bindingId,
    revision: 1,
    engine: RECIPE_PROGRAM_ENGINE,
    source: `function parse() { return ${JSON.stringify({ candidate })}; }`,
  };
  const input = programCaptureInput(binding, bodies);
  const result = await runRecipeProgram(recipe.source, input);
  assert.equal(result.status, "parsed");
  const payload = JSON.stringify(result);
  const { sha256, manifest } = prepareProgramCaptureSet(
    binding,
    recipe,
    bodies,
    expiry,
    bodies.map(({ url }) => ({
      requestedUrl: url,
      finalUrl: url,
      status: 200,
      redirects: [],
      contentType: "text/html",
    })),
    { payload, outcome },
  );
  return { binding, recipe, sha256, manifest, bodies, now: checkedAt, result: payload };
}

function replaceBody(f, index, search, replacement) {
  const bodies = f.bodies.map((row, i) =>
    i === index ? { ...row, body: row.body.replace(search, replacement) } : row,
  );
  assert.notEqual(bodies[index].body, f.bodies[index].body);
  return { ...f, bodies };
}

test("retained Finnish and English markup independently proves the exact ordered candidate", async () => {
  for (const language of Object.keys(locales)) {
    const f = await fixture(language);
    const sealed = await seal(f);
    const actual = await verifySealedComposedProgramCandidate(sealed, f.authority);
    assert.equal(actual.status, "verified", JSON.stringify(actual));
    assert.deepEqual(actual.candidate, f.candidate);
    assert.deepEqual(actual.candidate.headliners, [
      "Children Of Bodom",
      "Judas Priest",
      "Lorna Shore",
    ]);
    assert.equal(actual.candidate.ticketStatus, "available");
    assert.deepEqual(
      actual.verifiedEvidence.map(({ field, observedAt, sourceUrl, contentHash }) => {
        const expected = ["startDate", "endDate"].includes(field)
          ? 0
          : ["lineup", "headliners", "status"].includes(field)
            ? 1
            : 2;
        const ref = f.bodies[expected];
        assert.deepEqual(
          [observedAt, sourceUrl, contentHash],
          [ref.observedAt, ref.url, sha256Text(ref.body)],
        );
        return field;
      }),
      f.authority.allowedFields,
    );
    assert.equal(
      programCandidateEvidenceAuthority.safeParse(f.authority.evidenceAuthority).success,
      false,
    );
  }
});

test("global capture, role mapping and sealed result must all match", async () => {
  const f = await fixture();
  const sealed = await seal(f);
  const proof = (capture = sealed, authority = f.authority) =>
    verifySealedComposedProgramCandidate(capture, authority);
  assert.equal((await proof({ ...sealed, now: expiry })).status, "blocked");
  assert.equal((await proof({ ...sealed, now: at(1) })).status, "blocked");
  assert.equal((await proof({ ...sealed, bodies: sealed.bodies.slice(0, 2) })).status, "blocked");
  assert.equal(
    (
      await proof({
        ...sealed,
        bodies: replaceBody(f, 1, "Heaven Shall Burn", "Foreign Artist").bodies,
      })
    ).status,
    "blocked",
  );
  assert.equal(
    (
      await proof({
        ...sealed,
        result: sealed.result.replace("Heaven Shall Burn", "Foreign Artist"),
      })
    ).status,
    "blocked",
  );
  const adverse = structuredClone(f.authority);
  adverse.evidenceAuthority.composedHtml.lineup.role = "unapproved";
  assert.equal((await proof(sealed, adverse)).status, "blocked");
  assert.equal(
    (await proof(await seal(f, { status: "candidate", diagnostic: true }))).status,
    "blocked",
  );
  const wrongRole = {
    ...f,
    candidate: {
      ...f.candidate,
      evidence: f.candidate.evidence.map((item) =>
        item.field === "lineup" ? { ...item, sourceUrl: f.bodies[2].url } : item,
      ),
    },
  };
  assert.equal((await proof(await seal(wrongRole))).status, "blocked");
});

test("changed edition, canonical source, day, billing order, ambiguous and hidden rows are withheld", async () => {
  const f = await fixture();
  for (const variant of [
    replaceBody(f, 0, "02.–04.7.2027", "02.–04.7.2026"),
    replaceBody(f, 1, `href="${f.bodies[1].url}"`, 'href="https://elsewhere.test/2027-update/"'),
    replaceBody(f, 1, "Lauantai 3.7.2027", "Lauantai 4.7.2027"),
    replaceBody(f, 1, "Lauantai 3.7.2027", "Perjantai 3.7.2027"),
    replaceBody(f, 1, "Heaven Shall Burn, Stratovarius", "Stratovarius, Heaven Shall Burn"),
    replaceBody(f, 1, "Heaven Shall Burn, Stratovarius", "Heaven Shall Burn, Heaven Shall Burn"),
    replaceBody(
      f,
      1,
      "Judas Priest <br>I Prevail",
      "<span hidden>Judas Priest</span> <br>I Prevail",
    ),
    replaceBody(
      f,
      1,
      "Heaven Shall Burn, Stratovarius",
      '<img src="/poster.png">Heaven Shall Burn, Stratovarius',
    ),
  ]) {
    assert.equal(
      (await verifySealedComposedProgramCandidate(await seal(variant), f.authority)).status,
      "blocked",
    );
  }
});

test("navigation can stay verified when ordinary stock is absent, ancillary, disabled or contradictory", async () => {
  const f = await fixture("en");
  const seller = f.authority.evidenceAuthority.composedHtml.admission.seller.url;
  for (const variant of [
    replaceBody(f, 2, /("ticket-info__ticket-name">\s*)3 DAYS/, "$1VIP"),
    replaceBody(f, 2, "FRI-SUN", "FRI"),
    replaceBody(f, 2, `href="${seller}"`, `aria-disabled="true" href="${seller}"`),
    replaceBody(f, 2, `href="${seller}"`, `data-edition-year="2026" href="${seller}"`),
    replaceBody(f, 2, `href="${seller}"`, `href="https://elsewhere.test/tickets/"`),
    replaceBody(f, 2, "All tickets for Tuska 2027 are now on sale!", "Tuska 2027 is sold out!"),
  ]) {
    assert.equal(
      (await verifySealedComposedProgramCandidate(await seal(variant), f.authority)).status,
      "blocked",
    );
  }
  const unknown = replaceBody(
    f,
    2,
    "All tickets for Tuska 2027 are now on sale!",
    "No ordinary availability statement",
  );
  delete unknown.candidate.ticketStatus;
  unknown.candidate.evidence = unknown.candidate.evidence.filter(
    ({ field }) => field !== "ticketStatus",
  );
  delete unknown.candidate.fieldEditionYears.ticketStatus;
  const actual = await verifySealedComposedProgramCandidate(await seal(unknown), f.authority);
  assert.equal(actual.status, "verified", JSON.stringify(actual));
  assert.equal(actual.candidate.ticketsUrl, f.bodies[2].url);
  assert.equal(
    actual.verifiedEvidence.some(({ field }) => field === "ticketStatus"),
    false,
  );
});

test("visible competing date statements within the approved homepage region withhold a stale title", async () => {
  const f = await fixture();
  for (const [markup, expected] of [
    ["<h2>Tuska Festival - 09.–11.7.2027</h2>", "blocked"],
    ["<h2>Tuska Festival – 09.–11.7.2027</h2>", "blocked"],
    ["<h2>Tuska Festival—09.–11.7.2027</h2>", "blocked"],
    ["<div>Tuska Festival - <strong>09.–11.7.2027</strong></div>", "blocked"],
    ["Tuska Festival - 09.–11.7.2027", "blocked"],
    ["<h2>Tuska Festival - 02.–04.7.2027</h2>", "verified"],
    ["<h2 hidden>Tuska Festival - 09.–11.7.2027</h2>", "verified"],
    ["<div><nav><h2>Tuska Festival - 09.–11.7.2027</h2></nav></div>", "verified"],
    [
      '<div><section data-edition-year="2026"><h2>Tuska Festival - 09.–11.7.2026</h2></section></div>',
      "verified",
    ],
    ["<h2>Tuska Festival - 09.–11.7.2026</h2>", "blocked"],
    [
      '<section data-edition-year="2026"><h2>Tuska Festival - 09.–11.7.2026</h2></section>',
      "verified",
    ],
    ["<h2>09.–11.7.2027</h2><p>Helsinki, Suvilahti</p>", "verified"],
  ]) {
    const variant = replaceBody(f, 0, /<\/div>\s*$/u, markup + "</div>");
    assert.equal(
      (await verifySealedComposedProgramCandidate(await seal(variant), f.authority)).status,
      expected,
      markup,
    );
  }
  const sidebar = replaceBody(
    f,
    0,
    /<\/div>\s*$/u,
    "</div><aside><h2>Tuska Festival - 09.–11.7.2027</h2></aside>",
  );
  assert.equal(
    (await verifySealedComposedProgramCandidate(await seal(sidebar), f.authority)).status,
    "verified",
  );
});

test("ordinary card sold-out prose and surviving seller links both veto contrary proposals", async () => {
  const f = await fixture();
  assert.equal(f.candidate.ticketStatus, "available");
  const contradictory = replaceBody(f, 2, "</article>", "<p>Loppuunmyyty</p></article>");
  assert.equal(
    (await verifySealedComposedProgramCandidate(await seal(contradictory), f.authority)).status,
    "blocked",
  );

  const sibling = replaceBody(f, 2, "</article>", "</article><p>3 PÄIVÄÄ: Loppuunmyyty</p>");
  assert.equal(
    (await verifySealedComposedProgramCandidate(await seal(sibling), f.authority)).status,
    "blocked",
  );
  const ancillary = replaceBody(
    f,
    2,
    "data-ticket-info-panel>",
    "data-ticket-info-panel><aside>VIP: Loppuunmyyty</aside>",
  );
  const separateProduct = replaceBody(
    f,
    2,
    '<section id="acf-block',
    '<aside>VIP: Loppuunmyyty</aside><section id="acf-block',
  );
  assert.equal(
    (await verifySealedComposedProgramCandidate(await seal(ancillary), f.authority)).status,
    "blocked",
  );
  assert.equal(
    (await verifySealedComposedProgramCandidate(await seal(separateProduct), f.authority)).status,
    "verified",
  );

  const soldOut = replaceBody(
    f,
    2,
    f.local.saleText.replace("{year}", "2027"),
    f.local.soldText.replace("{year}", "2027"),
  );
  soldOut.candidate = { ...f.candidate, ticketStatus: "sold_out" };
  const misclassified = replaceBody(
    soldOut,
    2,
    /class="ticket-info__ticket-link"/gu,
    'class="new-shop-link"',
  );
  assert.equal(
    (await verifySealedComposedProgramCandidate(await seal(misclassified), f.authority)).status,
    "blocked",
  );

  const disabled = replaceBody(
    misclassified,
    2,
    /class="new-shop-link"/gu,
    'class="new-shop-link" aria-disabled="true"',
  );
  assert.equal(
    (await verifySealedComposedProgramCandidate(await seal(disabled), f.authority)).status,
    "verified",
  );
});

test("hidden and archived sold-out text does not veto current ordinary availability", async () => {
  const f = await fixture("en");
  const inHeading = replaceBody(
    f,
    2,
    /("ticket-info__ticket-name">\s*3 DAYS)/u,
    "$1<span hidden>Sold out</span>",
  );
  assert.equal(
    (await verifySealedComposedProgramCandidate(await seal(inHeading), f.authority)).status,
    "verified",
  );
  for (const [markup, insideCard, expected] of [
    ["<p hidden>Sold out</p>", false, "verified"],
    ['<div style="display:none"><p>Sold out</p></div>', true, "verified"],
    ['<div data-edition-year="2026"><p>Sold out</p></div>', false, "verified"],
    ['<p aria-label="Archived 2026">Sold out</p>', true, "verified"],
    ['<p data-edition-year="2027">Sold out</p>', true, "blocked"],
    ["<p>Sold out</p>", false, "blocked"],
  ]) {
    const changed = replaceBody(
      f,
      2,
      "</article>",
      insideCard ? markup + "</article>" : "</article>" + markup,
    );
    assert.equal(
      (await verifySealedComposedProgramCandidate(await seal(changed), f.authority)).status,
      expected,
      markup,
    );
  }
});

test("renaming checkout links cannot hide a second enabled merchant from a sold-out proof", async () => {
  const f = await fixture("en");
  const seller = f.authority.evidenceAuthority.composedHtml.admission.seller.url;
  const soldOut = replaceBody(
    f,
    2,
    f.local.saleText.replace("{year}", "2027"),
    f.local.soldText.replace("{year}", "2027"),
  );
  soldOut.candidate = { ...f.candidate, ticketStatus: "sold_out" };
  const onlySecondary = replaceBody(
    f,
    2,
    `href="${seller}"`,
    `href="${seller}" aria-disabled="true"`,
  );
  assert.equal(
    (await verifySealedComposedProgramCandidate(await seal(onlySecondary), f.authority)).status,
    "blocked",
  );
  const withoutPrimary = replaceBody(
    soldOut,
    2,
    `href="${seller}"`,
    `href="${seller}" aria-disabled="true"`,
  );
  const renamed = replaceBody(
    withoutPrimary,
    2,
    /class="ticket-info__ticket-link"/gu,
    'class="renamed-checkout"',
  );
  assert.equal(
    (await verifySealedComposedProgramCandidate(await seal(renamed), f.authority)).status,
    "blocked",
  );
});

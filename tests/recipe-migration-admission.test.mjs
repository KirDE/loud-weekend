import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { load } from "cheerio";
import { reportAdmissionMigrationCase } from "../lib/ingestion/recipe-migration-admission.ts";
import { createRecipeAcquirer } from "../lib/ingestion/recipes/acquisition.ts";
import { validateRecipeDraft } from "../lib/ingestion/recipes/drafts.ts";
import { diagnoseRecipeReplay, recipeCollectionOutcome } from "../lib/ingestion/recipes/replay.ts";
import {
  prepareRecipeCaptureSet,
  replaySealedRecipe,
} from "../lib/ingestion/recipes/sealed-replay.ts";

const origin = "https://www.readingfestival.com";
const root = origin + "/";
const ticketUrl = origin + "/tickets";
const officialTickets = readFileSync(
  new URL("./fixtures/reading-tickets-2027.html", import.meta.url),
  "utf8",
);
const soldOutTicketPage = (body) =>
  body
    .replaceAll("1st release", "Sold Out")
    .replaceAll(
      'href="https://www.ticketmaster',
      'aria-disabled="true" href="https://www.ticketmaster',
    );
// Only the ticket document was retained. This HTML isolates the tested conditional link.
const homepage =
  '<header><div class="action-bar_cta"><div>26-29 Aug 2027</div></div></header>' +
  '<a id="official-tickets" href="/tickets">Tickets</a>';
const observedAt = "2026-10-10T13:17:00.000Z";
const source = {
  id: "reading-admission-fixture",
  editionId: "reading-edition-fixture",
  festivalId: "reading-festival-fixture",
  festivalSlug: "reading",
  editionYear: 2027,
  url: root,
  strategies: ["json_ld_event", "html_fallback"],
  refreshPolicy: "every_3_days",
  enabled: true,
};
const current = {
  slug: source.festivalSlug,
  editionYear: source.editionYear,
  name: "Reading Festival",
  startDate: "2027-08-26",
  endDate: "2027-08-29",
  ticketsUrl: ticketUrl,
  ticketStatus: "available",
  status: "tba",
  lineup: [],
  headliners: [],
  country: "United Kingdom",
  countryCode: "GB",
  officialUrl: root,
};
const baseline = {
  version: 4,
  editionId: source.editionId,
  festivalId: source.festivalId,
  year: source.editionYear,
  startDate: current.startDate,
  endDate: current.endDate,
  status: "TBA",
  completeness: "TBA",
  organizerName: null,
  organizerPublicationId: null,
  lineup: [],
  tickets: { ticketStatus: "AVAILABLE", ticketsUrl: ticketUrl, provenanceSha256: "2".repeat(64) },
};
const binding = {
  version: 1,
  bindingId: "fixture-admission",
  revision: 1,
  origin,
  entryPath: "/",
  documentPaths: ["/", "/tickets"],
  editionYear: 2027,
};
const edition = {
  kind: "html",
  selector: ".action-bar_cta > div",
  dateRange: "englishMonthDayRange",
};
const recipe = {
  version: 1,
  recipeId: "fixture-admission",
  revision: 1,
  steps: [
    {
      id: "homepage",
      access: { kind: "entry" },
      format: "html",
      section: "body",
      edition: { ...edition, selector: "header > .action-bar_cta > div" },
      fields: {},
    },
    {
      id: "tickets",
      access: {
        kind: "link",
        from: "homepage",
        selector: "#official-tickets",
        targetPath: "/tickets",
      },
      format: "html",
      section: "body",
      edition,
      fields: {
        ordinaryAdmission: {
          kind: "pricedProducts",
          cardSelector: ".tickets_card",
          productSelector: ".tickets_card-content-wrapper-new > h3",
          productLabels: ["Weekend Camping", "Weekend Non-Camping"],
          productDateSelector: ".tickets_card-content-wrapper-new > .tickets_info-dropdown > nav",
          stockSelector: ".tickets_card-content-wrapper-new > .text-weight-semibold",
          soldOutText: "Sold Out",
          offerSelector: ".tickets_card-pricing-wrapper-new > .tickets_card-pricing-item",
          priceSelector: ".tickets_card-pricing-content > div",
          fullPriceLabels: ["1 payment of", "1 payment off"],
          buySelector: "a",
          buyText: "Buy",
          currency: "GBP",
          sellerOrigin: "https://www.ticketmaster.co.uk",
          sellerPathPrefix: "/event/",
          hiddenClasses: ["hide", "w-condition-invisible"],
        },
      },
    },
  ],
};

async function compare({
  home = homepage,
  tickets = officialTickets,
  childStatus = 200,
  selected = recipe,
  frozen = baseline,
  catalogue = current,
  routes = binding,
} = {}) {
  const requests = [];
  const acquire = createRecipeAcquirer(
    async (url, options) => {
      requests.push(url);
      assert.equal(options.redirect, "manual");
      assert(
        routes.documentPaths.some((path) => url === routes.origin + path),
        "only the two fixed document routes may be requested",
      );
      const response = new Response(url === root ? home : tickets, {
        status: url === root ? 200 : childStatus,
        headers: { "content-type": "text/html" },
      });
      return Object.defineProperty(response, "url", { value: url });
    },
    () => Date.parse(observedAt),
  );
  const acquired = await acquire(routes, selected);
  const report = await reportAdmissionMigrationCase({
    source,
    current: catalogue,
    baseline: frozen,
    binding: routes,
    recipe: selected,
    ...acquired,
    homepageEvidence: "fixture",
    replayAt: observedAt,
    expiresAt: "2026-10-11T13:17:00.000Z",
    revisions: { legacy: "f8cfb37263c67041327308a078ebc2ac11508ef7", recipe: "2".repeat(40) },
  });
  return { ...report, acquired, requests };
}

test("protected admission explicitly opts in to exactly two authorized HTML documents", () => {
  const linked = { ...recipe, linkedAdmission: true };
  assert.equal(validateRecipeDraft(binding, linked).recipe.linkedAdmission, true);
  assert.throws(() =>
    validateRecipeDraft({ ...binding, documentPaths: ["/", "/tickets", "/else"] }, linked),
  );
  const [entry, child] = recipe.steps;
  for (const steps of [
    [child],
    [entry, { ...child, required: false }],
    [entry, { ...child, edition: { kind: "html", selector: "time" } }],
    [entry, { ...child, access: { ...child.access, targetPath: "/other" } }],
  ]) {
    assert.throws(() => validateRecipeDraft(binding, { ...linked, steps }));
  }
});

test("protected acquisition preserves dates when no approved link opens and fails a required fetch", async () => {
  const linked = { ...recipe, linkedAdmission: true };
  const report = await compare({
    home: homepage.replace('href="/tickets"', 'href="/merchandise"'),
    selected: linked,
  });
  const { acquired: absent, requests } = report;
  assert.deepEqual(requests, [root]);
  assert.equal(absent.replay.steps[0].dateRange.startDate, current.startDate);
  assert.equal(absent.replay.steps[1].outcome, "notApplicable");
  assert.equal(absent.replay.requiredCollectionComplete, true);
  assert.equal(absent.replay.observations.ordinaryAdmission, undefined);
  assert.equal(recipeCollectionOutcome(absent.replay.steps), "success");
  assert.deepEqual(report.recipeFacts, report.legacyFacts);
  assert.equal(report.proofPlan.status, "planned");
  assert.deepEqual(report.proofPlan.changes, []);
  assert(!report.blockers.includes("operationalAdmissionUnavailable"));
  assert(!report.blockers.includes("nativeMissingLinkDispositionDiffers"));
  assert(report.blockers.includes("linkedAdmissionProductionSelectionBlocked"));
  assert.equal(report.decisions.recipe.publicationEligibility, "protectedNoChange");

  const { acquired: unavailable } = await compare({ selected: linked, childStatus: 503 });
  assert.equal(recipeCollectionOutcome(unavailable.replay.steps), "fetch_error");
  assert.equal(unavailable.replay.steps[1].discovery.targetUrl, ticketUrl);
  assert.equal(unavailable.replay.requiredCollectionComplete, false);

  const { acquired: complete } = await compare({ selected: linked });
  const [entry, child] = complete.captures;
  const unauthorizedBody = diagnoseRecipeReplay(binding, linked, [
    { ...entry, body: homepage.replace('<a id="official-tickets"', '<a id="unapproved"') },
    child,
  ]);
  assert.equal(unauthorizedBody.requiredCollectionComplete, false);
  assert.equal(unauthorizedBody.observations.ordinaryAdmission, undefined);
  assert.equal(unauthorizedBody.steps[1].reason, "linkEvidence");
});

test("linked admission may require an exact bounded set of agreeing anchors", async () => {
  const linked = structuredClone({ ...recipe, linkedAdmission: true });
  const [entry, child] = linked.steps;
  const selector = ".offered-tickets";
  child.access = { ...child.access, selector, matchCount: 2 };
  assert.equal(validateRecipeDraft(binding, linked).recipe.steps[1].access.matchCount, 2);
  for (const matchCount of [1, 5, 2.5]) {
    assert.throws(() =>
      validateRecipeDraft(binding, {
        ...linked,
        steps: [entry, { ...child, access: { ...child.access, matchCount } }],
      }),
    );
  }
  assert.throws(() => diagnoseRecipeReplay(binding, { ...linked, linkedAdmission: undefined }, []));

  const anchor = '<a class="offered-tickets" href="/tickets">Tickets</a>';
  const home = homepage.replace(
    '<a id="official-tickets" href="/tickets">Tickets</a>',
    anchor + anchor,
  );
  const success = await compare({ home, selected: linked });
  assert.deepEqual(success.requests, [root, ticketUrl]);
  assert.equal(success.acquired.replay.requiredCollectionComplete, true);
  assert.equal(success.acquired.replay.observations.ordinaryAdmission.value, "available");
  assert.deepEqual(success.proofPlan.changes, []);
  const absolute = await compare({
    home: home.replaceAll('href="/tickets"', 'href="' + ticketUrl + '"'),
    selected: linked,
  });
  assert.deepEqual(absolute.requests, [root, ticketUrl]);
  assert.equal(absolute.acquired.replay.steps[1].discovery.linkForm, "absolute");
  const expired = "2026-10-11T13:17:00.000Z";
  const { captures, acquisition } = success.acquired;
  const sealed = prepareRecipeCaptureSet(binding, linked, captures, expired, acquisition);
  assert.deepEqual(sealed.manifest.linkedAdmission.link, {
    parentStepId: "homepage",
    parentDocumentSha256: sealed.manifest.documents[0].sha256,
    linkSelector: selector,
    targetUrl: ticketUrl,
    outcome: "approved",
    form: "rootRelative",
  });
  const exact = replaySealedRecipe(
    binding,
    linked,
    sealed.sha256,
    sealed.manifest,
    captures,
    observedAt,
  );
  assert.equal(exact.status, "replayed");
  assert.equal(exact.preview.requiredCollectionComplete, true);

  for (const [label, body] of [
    ["one remaining", home.replace(anchor, "")],
    ["three anchors", home + anchor],
    ["mixed routes", home.replace('href="/tickets"', 'href="/elsewhere"')],
    ["mixed forms", home.replace('href="/tickets"', 'href="' + ticketUrl + '"')],
    [
      "foreign anchors",
      home.replaceAll('href="/tickets"', 'href="https://elsewhere.example.test/tickets"'),
    ],
    ["hidden anchor", home.replace(anchor, "<div hidden>" + anchor + "</div>")],
    ["inert anchor", home.replace(anchor, "<div inert>" + anchor + "</div>")],
    ["disabled anchor", home.replace(anchor, '<div aria-disabled="true">' + anchor + "</div>")],
    ["not an anchor", home.replace(anchor, '<span class="offered-tickets">Tickets</span>')],
    ["alternate base", '<base href="https://elsewhere.example.test/">' + home],
    [
      "absolute with base",
      '<base href="https://elsewhere.example.test/">' +
        home.replaceAll('href="/tickets"', 'href="' + ticketUrl + '"'),
    ],
  ]) {
    const invalid = await compare({ home: body, selected: linked });
    assert.deepEqual(invalid.requests, [root], label);
    assert.equal(invalid.acquired.replay.requiredCollectionComplete, false, label);
    assert.equal(invalid.acquired.replay.steps[1].reason, "linkEvidence", label);
    const unapproved = [{ ...captures[0], body }, captures[1]];
    const record = prepareRecipeCaptureSet(binding, linked, unapproved, expired, acquisition);
    assert.equal(record.manifest.linkedAdmission.link.outcome, "rejected", label);
    const replay = replaySealedRecipe(
      binding,
      linked,
      record.sha256,
      record.manifest,
      unapproved,
      observedAt,
    );
    assert.equal(replay.status, "replayed", label);
    assert.equal(replay.preview.requiredCollectionComplete, false, label);
    assert.equal(replay.preview.observations.ordinaryAdmission, undefined, label);
  }

  const datesOnly = await compare({ home: home.replaceAll(anchor, ""), selected: linked });
  assert.deepEqual(datesOnly.requests, [root]);
  assert.equal(datesOnly.acquired.replay.steps[1].outcome, "notApplicable");
  assert.equal(datesOnly.acquired.replay.requiredCollectionComplete, true);
  const forbidden = await compare({ home, childStatus: 403, selected: linked });
  assert.deepEqual(forbidden.requests, [root, ticketUrl]);
  assert.equal(recipeCollectionOutcome(forbidden.acquired.replay.steps), "fetch_error");
  assert.deepEqual(forbidden.acquired.failures, [
    { reason: "http", status: 403, stepId: child.id },
  ]);
  delete child.access.matchCount;
  const legacyDefault = await compare({ home, selected: linked });
  assert.deepEqual(legacyDefault.requests, [root]);
  assert.equal(legacyDefault.acquired.replay.steps[1].linkFailure.kind, "ambiguousMatch");
});

test("the protected profile stages a dated child with no visible stock section as unknown", async () => {
  const linked = structuredClone({ ...recipe, linkedAdmission: true });
  linked.steps[1].fields.ordinaryAdmission.cardSection = ".unavailable-stock";
  const { acquired, requests } = await compare({ selected: linked });
  assert.deepEqual(requests, [root, ticketUrl]);
  assert.equal(acquired.replay.requiredCollectionComplete, true);
  assert.equal(acquired.replay.steps[1].dateRange.endDate, current.endDate);
  assert.equal(acquired.replay.steps[1].pricedAdmission.state, "unknown");
  assert.equal(acquired.replay.observations.ordinaryAdmission, undefined);
});

test("retained ticket document and fixed homepage discovery give the same four no-op facts", async () => {
  const { legacyFacts, recipeFacts, proofPlan, legacyRequests, requests, comparison } =
    await compare();
  assert.deepEqual(requests, [root, ticketUrl]);
  assert.deepEqual(legacyRequests, requests);
  assert.deepEqual(recipeFacts, legacyFacts);
  assert.deepEqual(recipeFacts, {
    startDate: current.startDate,
    endDate: current.endDate,
    ticketsUrl: ticketUrl,
    ticketStatus: "available",
  });
  assert.equal(proofPlan.status, "planned");
  assert.equal(proofPlan.changed, false);
  assert.deepEqual(
    proofPlan.proof.stock.pricedAdmission.products.map(({ label, state }) => [label, state]),
    [
      ["Weekend Camping", "available"],
      ["Weekend Non-Camping", "available"],
    ],
  );
  assert.equal(proofPlan.proof.discovery.targetUrl, ticketUrl);
  assert.equal(comparison.context.legacy.inputDigest, comparison.context.recipe.inputDigest);
  assert.throws(() => validateRecipeDraft(binding, recipe), /offline parity only/);
});

test("a real-shape stock change reaches the protected planner but exposes delivery and authority gaps", async () => {
  const report = await compare({ tickets: soldOutTicketPage(officialTickets) });
  assert.deepEqual(report.recipeFacts, report.legacyFacts);
  assert.equal(report.recipeFacts.ticketStatus, "sold_out");
  assert.equal(report.proofPlan.status, "planned");
  assert.equal(report.proofPlan.changed, true);
  assert(
    report.comparison.differences.some(
      ({ section, key }) => section === "decision" && key === "proposedDownstreamWork",
    ),
  );
  assert.equal(
    report.decisions.legacy.proposedDownstreamWork.notifications[0].type,
    "TICKETS_SOLD_OUT",
  );
  assert.deepEqual(report.decisions.recipe.proposedDownstreamWork.notifications, []);
  assert(report.blockers.includes("ticketReviewAuthorityAndNotificationParityPending"));
});

test("a sold-out label and a visible trusted Buy on the same product leave its stock unknown", async () => {
  const report = await compare({ tickets: officialTickets.replaceAll("1st release", "Sold Out") });
  assert.equal(report.legacyFacts.ticketStatus, "sold_out");
  assert.equal(report.recipeFacts.ticketStatus, null);
  assert.equal(report.proofPlan.status, "stockUnknown");
  assert.deepEqual(
    report.evidence.recipe.steps[1].pricedAdmission.products.map((item) => item.state),
    ["unknown", "unknown"],
  );
});

test("homepage with no approved link retains dates and differs from a failed required ticket request", async () => {
  const absent = await compare({
    home: homepage.replace('href="/tickets"', 'href="https://invalid.example/tickets"'),
  });
  assert.deepEqual(absent.requests, [root]);
  assert.deepEqual(absent.legacyRequests, [root]);
  assert.deepEqual(absent.recipeFacts, absent.legacyFacts);
  assert.equal(absent.proofPlan.status, "datesOnly");
  assert.equal(absent.decisions.recipe.publicationEligibility, "offlineOnly");
  assert(absent.blockers.includes("operationalAdmissionUnavailable"));
  assert(absent.blockers.includes("nativeMissingLinkDispositionDiffers"));
  const failed = await compare({ childStatus: 403 });
  assert.deepEqual(failed.requests, [root, ticketUrl]);
  assert.deepEqual(failed.legacyRequests, failed.requests);
  assert.deepEqual(failed.acquired.failures, [{ stepId: "tickets", reason: "http", status: 403 }]);
  assert.deepEqual(failed.recipeFacts, failed.legacyFacts);
  assert.deepEqual(failed.proofPlan, { status: "blocked", reason: "fetchError" });
  assert.equal(failed.recipeOutcome, "fetch_error");
});

test("ambiguous dates and untrusted, hidden or disabled purchase controls cannot plan a status", async () => {
  for (const tickets of [
    officialTickets.replaceAll("www.ticketmaster.co.uk", "invalid.example"),
    officialTickets.replaceAll(">Buy<", ">Coming Soon<"),
    officialTickets.replaceAll(
      'class="button is-small w-inline-block"',
      'class="button hide is-small w-inline-block"',
    ),
    officialTickets.replaceAll(
      'href="https://www.ticketmaster',
      'aria-disabled="true" href="https://www.ticketmaster',
    ),
    officialTickets.replaceAll("August 2027", "August 2026"),
  ]) {
    const report = await compare({ tickets });
    assert.equal(report.recipeFacts.ticketStatus, null);
    assert.equal(report.proofPlan.status, "stockUnknown");
  }
  const shifted = await compare({
    tickets: officialTickets.replaceAll("26-29 Aug 2027", "27-30 Aug 2027"),
  });
  assert.deepEqual(shifted.proofPlan, {
    status: "blocked",
    reason: "editionDatesMismatchOrUnproven",
  });
  const conflicting = await compare({
    tickets: officialTickets + '<div class="action-bar_cta"><div>27-30 Aug 2027</div></div>',
  });
  assert.equal(conflicting.recipeFacts.ticketStatus, null);
  assert.equal(conflicting.recipeOutcome, "parser_error");
});

test("price and purchase intent agree within one offer and missing products do not establish sold-out", async () => {
  const wrongRow = load(officialTickets);
  for (const card of wrongRow(".tickets_card").toArray()) {
    const offers = wrongRow(card).find(".tickets_card-pricing-item");
    offers.eq(0).children("a").attr("aria-disabled", "true");
    offers.eq(1).find(".heading-style-h3").text("Installments");
  }
  const mixed = await compare({ tickets: wrongRow.html() });
  assert.equal(mixed.legacyFacts.ticketStatus, "available");
  assert.equal(mixed.recipeFacts.ticketStatus, null);
  assert.equal(mixed.proofPlan.status, "stockUnknown");

  const missingProduct = load(soldOutTicketPage(officialTickets));
  missingProduct(".tickets_card")
    .filter((_, node) => missingProduct(node).find("h3").text().trim() === "Weekend Non-Camping")
    .remove();
  const absent = await compare({ tickets: missingProduct.html() });
  assert.equal(absent.legacyFacts.ticketStatus, "sold_out");
  assert.equal(absent.recipeFacts.ticketStatus, null);
  assert.deepEqual(absent.evidence.recipe.steps[1].pricedAdmission.missingLabels, [
    "Weekend Non-Camping",
  ]);
  assert.equal(absent.comparison.status, "unresolvedDifference");
});

test("one visible scoped card container holds nested rows and rejects disabled ancestors", async () => {
  const markup = load(officialTickets);
  const group = markup('<main class="test-cards"></main>');
  markup(".tickets_card")
    .toArray()
    .forEach((node) => {
      const card = markup(node);
      card.find("nav").html("<p>This edition is August 2027</p><p>Read the festival advice.</p>");
      group.append(markup("<section></section>").append(card));
    });
  markup("body").append(group);
  const selected = structuredClone(recipe);
  selected.steps[1].fields.ordinaryAdmission.cardSection = ".test-cards";
  assert.equal(
    (await compare({ tickets: markup.html(), selected })).recipeFacts.ticketStatus,
    "available",
  );

  markup(".tickets_card-pricing-wrapper-new").attr("aria-disabled", " true ");
  assert.equal(
    (await compare({ tickets: markup.html(), selected })).recipeFacts.ticketStatus,
    null,
  );

  markup("body").append('<main class="test-cards"></main>');
  assert.equal((await compare({ tickets: markup.html(), selected })).recipeOutcome, "parser_error");
});

test("deposit Buy controls and contradictory full prices cannot establish an ordinary offer", async () => {
  const depositOnly = load(officialTickets);
  for (const card of depositOnly(".tickets_card").toArray()) {
    depositOnly(card).find(".tickets_card-pricing-item").first().children("a").remove();
  }
  const unpriced = await compare({ tickets: depositOnly.html() });
  assert.equal(unpriced.legacyFacts.ticketStatus, "available");
  assert.equal(unpriced.recipeFacts.ticketStatus, null);
  assert.equal(unpriced.proofPlan.status, "stockUnknown");

  const duplicate = load(officialTickets);
  const fullRows = duplicate(".tickets_card")
    .toArray()
    .map((card) => duplicate(card).find(".tickets_card-pricing-item").first());
  for (const row of fullRows) row.after(row.clone());
  assert.equal(
    (await compare({ tickets: duplicate.html() })).recipeFacts.ticketStatus,
    "available",
  );
  for (const row of fullRows) {
    const price = row.find(".tickets_card-price-text");
    price.text(price.text().replace("£", "£ ") + ".00");
  }
  const equivalent = await compare({ tickets: duplicate.html() });
  assert.equal(equivalent.recipeFacts.ticketStatus, "available");
  assert.deepEqual(
    equivalent.evidence.recipe.steps[1].pricedAdmission.products.map((item) => item.offer.price),
    ["£ 326.00", "£ 296.00"],
  );
  for (const row of fullRows) row.find(".tickets_card-price-text").text("£999");
  assert.equal((await compare({ tickets: duplicate.html() })).recipeFacts.ticketStatus, null);
});

test("the same year and facts cannot substitute for the exact frozen edition and festival", async () => {
  for (const field of ["editionId", "festivalId"]) {
    await assert.rejects(
      compare({ frozen: { ...baseline, [field]: "different-owner" } }),
      /exact source, frozen edition and two-page proof/,
    );
  }
});

test("the native admission comparison preserves sale, sold-out and exact URL notification effects", async () => {
  const linked = { ...recipe, linkedAdmission: true };
  const unchanged = await compare({ selected: linked });
  assert.equal(unchanged.decisions.recipe.publicationEligibility, "protectedNoChange");
  assert.deepEqual(unchanged.proofPlan.changes, []);
  assert.deepEqual(unchanged.decisions.recipe.proposedDownstreamWork, {
    notifications: [],
    playlistJobs: 0,
  });

  const oldUrl = origin + "/previous-tickets";
  const changed = await compare({
    selected: linked,
    catalogue: { ...current, ticketStatus: "sold_out", ticketsUrl: oldUrl },
    frozen: {
      ...baseline,
      tickets: { ...baseline.tickets, ticketStatus: "SOLD_OUT", ticketsUrl: oldUrl },
    },
  });
  assert.equal(changed.decisions.recipe.publicationEligibility, "protectedApprovalRequired");
  assert.deepEqual(changed.decisions.recipe.changes, changed.decisions.legacy.changes);
  assert.deepEqual(
    changed.decisions.recipe.changes.map(({ field }) => field),
    ["ticketsUrl", "ticketStatus"],
  );
  assert.deepEqual(
    changed.decisions.recipe.proposedDownstreamWork,
    changed.decisions.legacy.proposedDownstreamWork,
  );
  assert.deepEqual(
    changed.decisions.recipe.proposedDownstreamWork.notifications.map(({ type }) => type),
    ["TICKETS_ON_SALE", "TICKETS_ON_SALE"],
  );
  const soldOut = await compare({ selected: linked, tickets: soldOutTicketPage(officialTickets) });
  assert.deepEqual(
    soldOut.decisions.recipe.proposedDownstreamWork,
    soldOut.decisions.legacy.proposedDownstreamWork,
  );
  assert.equal(
    soldOut.decisions.recipe.proposedDownstreamWork.notifications[0].type,
    "TICKETS_SOLD_OUT",
  );
});

test("the native comparison retains the raw date decision beside the protected correction policy", async () => {
  const linked = { ...recipe, linkedAdmission: true };
  const datesOnly = homepage.replace('href="/tickets"', 'href="/merchandise"');
  const filled = await compare({
    selected: linked,
    home: datesOnly,
    catalogue: { ...current, startDate: undefined, endDate: undefined },
    frozen: { ...baseline, startDate: null, endDate: null },
  });
  assert.equal(filled.proofPlan.requiresDateCorrection, false);
  assert(
    !filled.comparison.differences.some(
      ({ section, key }) =>
        section === "decision" && (key === "changes" || key === "proposedDownstreamWork"),
    ),
  );

  const sameDay = await compare({
    selected: linked,
    home: datesOnly.replace("26-29", "26-26"),
    catalogue: { ...current, startDate: undefined, endDate: undefined },
    frozen: { ...baseline, startDate: null, endDate: null },
  });
  assert.equal(sameDay.decisions.legacy.changes.length, 2);
  assert.equal(sameDay.decisions.recipe.changes.length, 2);
  assert.equal(sameDay.decisions.legacy.proposedDownstreamWork.notifications.length, 1);
  assert.equal(sameDay.decisions.recipe.proposedDownstreamWork.notifications.length, 1);
  assert(!sameDay.comparison.differences.some(({ key }) => key === "proposedDownstreamWork"));

  const drift = await compare({ selected: linked, home: datesOnly.replace("26-29", "27-30") });
  assert.equal(drift.recipeOutcome, "success");
  assert.deepEqual(drift.proofPlan, {
    status: "blocked",
    reason: "admissionDateCorrectionUnproven",
  });
  assert.deepEqual(
    drift.decisions.legacy.changes.map(({ field, reviewRequired }) => [field, reviewRequired]),
    [
      ["startDate", true],
      ["endDate", true],
    ],
  );
  assert.deepEqual(drift.decisions.recipe.proposedDownstreamWork, {
    notifications: [],
    playlistJobs: 0,
  });

  const correction = await compare({
    selected: linked,
    home: homepage.replace("26-29", "27-30"),
    tickets: officialTickets.replaceAll("26-29", "27-30"),
  });
  assert.equal(correction.proofPlan.requiresDateCorrection, true);
  assert.deepEqual(correction.decisions.recipe.reviewReasons, [
    "dateCorrectionConfirmationRequired",
  ]);
  assert.deepEqual(correction.decisions.recipe.changes, correction.decisions.legacy.changes);
  assert.deepEqual(correction.decisions.legacy.proposedDownstreamWork.notifications, []);
  assert.deepEqual(
    correction.decisions.recipe.proposedDownstreamWork.notifications.map(({ type }) => type),
    ["FESTIVAL_DATE_MOVED", "FESTIVAL_DATE_MOVED"],
  );

  const childOnly = await compare({
    selected: linked,
    tickets: officialTickets.replaceAll("26-29", "27-30"),
  });
  assert.equal(childOnly.legacyFacts.startDate, "2027-08-27");
  assert.equal(childOnly.recipeOutcome, "parser_error");
  assert.equal(childOnly.proofPlan.status, "blocked");
  assert.deepEqual(childOnly.decisions.recipe.proposedDownstreamWork, {
    notifications: [],
    playlistJobs: 0,
  });
});

test("the native plan stays independent of legacy discovery and retains the measured route difference", async () => {
  const selected = structuredClone({ ...recipe, linkedAdmission: true });
  selected.steps[1].access.targetPath = "/ticket-office";
  const result = await compare({
    selected,
    routes: { ...binding, documentPaths: ["/", "/ticket-office"] },
    home: homepage.replace('href="/tickets"', 'href="/ticket-office"'),
  });
  assert.deepEqual(result.requests, [root, origin + "/ticket-office"]);
  assert.deepEqual(result.legacyRequests, [root]);
  assert(result.blockers.includes("legacyDiscoveryDiffers"));
  assert.equal(result.legacyFacts.ticketsUrl, null);
  assert.equal(result.recipeFacts.ticketsUrl, origin + "/ticket-office");
  assert.equal(result.proofPlan.status, "planned");
  assert.equal(result.decisions.recipe.changes[0].field, "ticketsUrl");
  assert.equal(
    result.decisions.recipe.proposedDownstreamWork.notifications[0].type,
    "TICKETS_ON_SALE",
  );
});

test("an admitted URL change announces sales only with affirmative ordinary stock evidence", async () => {
  const oldUrl = origin + "/previous-tickets";
  const previous = {
    catalogue: { ...current, ticketsUrl: oldUrl },
    frozen: { ...baseline, tickets: { ...baseline.tickets, ticketsUrl: oldUrl } },
  };
  const unproven = structuredClone({ ...recipe, linkedAdmission: true });
  unproven.steps[1].fields.ordinaryAdmission.cardSection = ".unavailable-stock";
  const unknown = await compare({ ...previous, selected: unproven });
  assert.deepEqual(
    unknown.proofPlan.changes.map(({ field }) => field),
    ["ticketsUrl"],
  );
  assert.equal(unknown.proofPlan.observation.child.stock, "unknown");
  assert.deepEqual(unknown.decisions.recipe.proposedDownstreamWork.notifications, []);
  assert.equal(
    unknown.decisions.legacy.proposedDownstreamWork.notifications[0].type,
    "TICKETS_ON_SALE",
  );

  const soldOut = await compare({
    ...previous,
    selected: { ...recipe, linkedAdmission: true },
    tickets: soldOutTicketPage(officialTickets),
  });
  assert.deepEqual(
    soldOut.proofPlan.changes.map(({ field }) => field),
    ["ticketsUrl", "ticketStatus"],
  );
  assert.deepEqual(
    soldOut.decisions.recipe.proposedDownstreamWork.notifications.map(({ type }) => type),
    ["TICKETS_SOLD_OUT"],
  );
  assert.deepEqual(
    soldOut.decisions.legacy.proposedDownstreamWork.notifications.map(({ type }) => type),
    ["TICKETS_ON_SALE", "TICKETS_SOLD_OUT"],
  );
});

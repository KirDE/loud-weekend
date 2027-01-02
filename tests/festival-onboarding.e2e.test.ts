import { database, databaseOf } from "../lib/database.ts";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { POST as sendForm } from "../app/api/submissions/route.ts";
import { decideSubmission } from "../lib/admin-store.ts";
import { claimOperationalState } from "../lib/catalog/operational-state.ts";
import { readCatalog } from "../lib/catalog/repository.ts";
import { isPublicEdition } from "../lib/catalog/season-attendance.ts";
import { publicSeasonEditions } from "../lib/catalog/seasons.ts";
import { db } from "../lib/db.ts";
import { clientPools } from "../lib/prisma-client.mjs";
import { decideFestivalRequest } from "../lib/festival-requests/decision.ts";
import { readOpenRequests } from "../lib/festival-requests/open-requests.ts";
import { storeFestivalSuggestion } from "../lib/festival-suggestions/queue.ts";
import {
  festivalSuggestion,
  readFestivalSuggestion,
} from "../lib/festival-suggestions/suggestion.ts";
import {
  onboardFestival,
  onboardFestivalInput,
  onboardingAction,
} from "../lib/ingestion/festival-onboarding.ts";
import { claimNextDueSource } from "../lib/ingestion/lease.ts";
import { changeRecipeActivation } from "../lib/ingestion/recipes/activation.ts";
import { RecipeAdministratorRequiredError } from "../lib/ingestion/recipes/drafts.ts";
import { executeDueRecipe } from "../lib/ingestion/recipes/due-worker.ts";
import {
  prepareRecipeImportEvent,
  readRecipeImportEvent,
} from "../lib/ingestion/recipes/import-event.ts";
import {
  enableRecipeSource,
  moveRecipeSource,
  retireRecipeSource,
} from "../lib/ingestion/recipes/source-move.ts";
import { readSharedPlan } from "../lib/plan-share.ts";
import { submissionFingerprint } from "../lib/submission-fingerprint.ts";
import { reviewNewFestival } from "../lib/submission-new-festival.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
process.env.SUBMISSION_HASH_SALT = "synthetic-submission-salt";

const run = randomUUID().slice(0, 8);
const year = new Date().getUTCFullYear() + 1;
const user = (role: "ADMIN" | "EDITOR") =>
  db.user.create({ data: { email: `${role}-${randomUUID()}@example.test`, role } });
const admin = await user("ADMIN");
const created = { festival: { slug: { endsWith: run } } };

// The country rule needs a festival of the same country, whatever the seed contains.
await db.festival.create({
  data: {
    slug: `known-open-air-${run}`,
    name: `Knówn Open-Air ${run}`,
    country: "Germany",
    countryCode: "DE",
    officialUrl: `https://known.${run}.example.test/festival/`,
    genres: [],
  },
});
test.after(async () => {
  await db.festivalSource.updateMany({ where: created, data: { enabled: false } });
  // A later drain of the notification outbox must not find the synthetic publication.
  const publication = { festivalSlug: { endsWith: run } };
  await db.ingestionNotificationOutbox.deleteMany({ where: { publication } });
  await db.festival.deleteMany({ where: created.festival });
  await db.$disconnect();
});

// The complete example of the guide is the fixture of these tests.
const guide = await readFile("docs/festival-onboarding.md", "utf8");
const [examplePage, parser, verifier, exampleRequest] = [
  ...guide.matchAll(/```(?:html|js|json)\n([^]*?)```/g),
].map(([, block]) => block);

function festival(label: string) {
  const slug = `${label}-${run}`;
  const name = `${label.replaceAll("-", " ")} ${run}`;
  const url = `https://${slug}.example.org/`;
  const adapt = (text: string, edition = year) =>
    text
      .replaceAll("sample-fest", slug)
      .replaceAll("Sample Fest", name)
      .replaceAll("Sample Open Air", `${name} Open Air`)
      .replaceAll("2027", String(edition));
  const page = (edition = year, extra = "") => adapt(examplePage, edition) + extra;
  const command = onboardFestivalInput.parse(JSON.parse(adapt(exampleRequest)));
  command.access = "festival-onboarding";
  Object.assign(command.recipe.recipe as object, {
    source: adapt(parser),
    verification: adapt(verifier),
  });
  const requests: string[] = [];
  const answer = (body: string) => () => async (target: string) => {
    requests.push(target);
    return Object.defineProperty(
      new Response(body, { headers: { "content-type": "text/html" } }),
      "url",
      { value: target },
    );
  };
  const onboard = (change: Partial<typeof command> = {}, database = db, body = page()) =>
    onboardFestival(database, { ...command, ...change }, admin.id, answer(body));
  /** The next scheduled check, with this page as the answer of the official site. */
  async function check(body: string) {
    const now = new Date();
    const { id } = await db.festivalSource.findFirstOrThrow({ where: { festivalSlug: slug } });
    await db.festivalSource.update({ where: { id }, data: { nextRunAt: new Date(0) } });
    const claim = await claimNextDueSource(databaseOf(db), {
      owner: randomUUID(),
      ttlMs: 120_000,
      now,
    });
    assert(claim?.kind === "recipe");
    assert.equal(claim.lease.id, id, "no other source of this database is due");
    const result = await executeDueRecipe(
      databaseOf(db),
      claim,
      { trigger: "SCHEDULE", sourceCommit: "a".repeat(40) },
      answer(body),
    );
    return { result, event: await readRecipeImportEvent(databaseOf(db), claim.pin.attemptId) };
  }
  return { slug, name, url, page, command, requests, onboard, check };
}

/** The same request for the English page of the official site. */
function englishPage({ source, recipe }: ReturnType<typeof festival>["command"]) {
  const binding = { ...(recipe.binding as object), entryPath: "/en/", documentPaths: ["/en/"] };
  return { source: { ...source, url: `${source.url}en/` }, recipe: { ...recipe, binding } };
}

async function visible(slug: string) {
  const { festivals, editions } = await readCatalog({ database });
  const shown = await database.orm.public.FestivalEdition.where(isPublicEdition)
    .where((edition) => edition.festival.some({ slug }))
    .select("id")
    .first();
  const places = [
    festivals.some((item) => item.slug === slug),
    publicSeasonEditions(editions).some((item) => item.slug === slug),
    shown !== null,
  ];
  assert.equal(new Set(places).size, 1, "every public reader agrees");
  return places[0];
}

const submissions = ({ name, url }: { name: string; url: string }) =>
  db.festivalSubmission.findMany({
    where: { fingerprint: submissionFingerprint(name, year, url) },
    include: { audit: true },
  });
const refusal = async (result: ReturnType<typeof onboardFestival>) => {
  const { status, ...rest } = await result;
  assert.equal(status, "refused");
  return rest as { reason: string; detail?: string };
};

test("one call prepares a hidden festival that its first observation makes public", async () => {
  const f = festival("first-call");
  const first = await f.onboard();
  assert(first.status === "completed", JSON.stringify(first));
  assert.equal(first.visibility, "hidden");
  assert.equal(first.revision, 1);
  assert.equal(first.lastAttemptAt, null);
  assert.deepEqual(f.requests, [f.url]);
  assert.equal(await visible(f.slug), false);
  assert.deepEqual(await f.onboard(), { ...first, status: "unchanged" });
  assert.deepEqual(f.requests, [f.url], "a finished festival needs no request");

  // The credential and each step stay in the audit. No person's session is involved.
  const { festivalSlug, editionId, sourceId } = first;
  const audits = await db.adminAuditEntry.findMany({
    where: { resourceKey: sourceId },
    orderBy: { createdAt: "asc" },
    select: { action: true, actorId: true, actorLabel: true },
  });
  assert(audits.every(({ actorId }) => actorId === admin.id));
  assert.deepEqual(audits.at(-1), {
    action: onboardingAction,
    actorId: admin.id,
    actorLabel: "festival-onboarding",
  });
  const [{ status, audit }] = await submissions(f);
  assert.equal(status, "APPROVED");
  assert.deepEqual(audit.find(({ action }) => action === "APPROVED")?.detail, {
    source: "festival-onboarding",
  });

  // Not even a shared plan that names the festival shows it.
  const document = await db.syncDocument.create({
    data: {
      userId: admin.id,
      kind: "FESTIVAL_PLANS",
      payload: { attendance: { [festivalSlug]: "going" } },
    },
  });
  const link = `plan1-${randomBytes(18).toString("base64url")}`;
  const expiresAt = new Date(Date.now() + 60_000);
  await db.shareLink.create({
    data: { slug: link, userId: admin.id, documentId: document.id, expiresAt },
  });
  assert.deepEqual((await readSharedPlan(link))?.payload.attendance, {});

  // A failed first check reports itself and publishes nothing.
  const failed = await f.check("<h1>Moved</h1>");
  assert.deepEqual(failed.result, { status: "failed", reason: "parser_error" });
  assert(failed.event && (await prepareRecipeImportEvent(databaseOf(db), failed.event)).event);
  const waiting = await f.onboard();
  assert(waiting.status === "unchanged");
  assert.equal(waiting.visibility, "hidden");
  assert.equal(waiting.lastError, "parser_error");
  assert.equal(await visible(f.slug), false);

  const accepted = await f.check(f.page());
  assert.equal(accepted.result.status, "published");
  assert.equal(await visible(f.slug), true);
  const edition = await db.festivalEdition.findUniqueOrThrow({
    where: { id: editionId },
    include: { provenance: true, festival: true },
  });
  assert.equal(edition.recordState, "CURRENT");
  assert.equal(edition.status, "CONFIRMED");
  assert.equal(edition.startDate?.toISOString().slice(0, 10), `${year}-07-08`);
  assert.equal(edition.festival.city, "Sample Town");
  assert.deepEqual(
    edition.provenance.filter(({ field }) => ["edition", "onboarding"].includes(field)).length,
    1,
  );
  assert.deepEqual((await readSharedPlan(link))?.payload.attendance, { [festivalSlug]: "going" });
  const online = await f.onboard();
  assert(online.status === "unchanged");
  assert.equal(online.visibility, "public");
  assert.equal(online.auditId, first.auditId);
  assert.deepEqual((await f.check(f.page())).result, { status: "unchanged" });

  // Another page of the site neither adds a second source nor restarts one that an administrator stopped.
  const secondPage = { reason: "sourceConflict", detail: f.url };
  assert.deepEqual(await refusal(f.onboard(englishPage(f.command))), secondPage);
  const stop = { sourceId, actorId: admin.id, reason: "Stop the checks", target: null };
  await changeRecipeActivation(db, { ...stop, expectedGeneration: 1 });
  assert.equal((await refusal(f.onboard())).reason, "selectionRefused");
  assert.deepEqual(await refusal(f.onboard(englishPage(f.command))), secondPage);
  assert.equal(await db.festivalSource.count({ where: { festivalSlug } }), 1);
});

test("a corrected page replaces a source that never had a recipe", async () => {
  const f = festival("corrected-page");
  const interrupted = new Proxy(db, {
    get(target, key) {
      if (key === "importerRecipeDraft") throw new Error("Connection lost");
      return Reflect.get(target, key, target);
    },
  });
  clientPools.set(interrupted, clientPools.get(db)!);
  await assert.rejects(f.onboard({}, interrupted), /Connection lost/);
  assert.equal(await db.festivalSource.count({ where: { festivalSlug: f.slug } }), 1);
  const corrected = await f.onboard(englishPage(f.command));
  assert.equal(corrected.status, "completed", JSON.stringify(corrected));
  assert.deepEqual(await refusal(f.onboard()), {
    reason: "sourceConflict",
    detail: `${f.url}en/`,
  });
  // An administrator can switch the unused source off and on and move it while the festival is hidden.
  const unused = await db.festivalSource.findFirstOrThrow({
    where: { festivalSlug: f.slug, url: f.url },
  });
  const reason = "Exercise the source operations of a hidden festival";
  const scope = { sourceId: unused.id, editionId: unused.editionId!, expectedUrl: f.url, reason };
  await retireRecipeSource(db, { operation: "retireSource", ...scope }, admin.id);
  const enable = { operation: "enableSource", refreshPolicy: "daily", ...scope } as const;
  assert.ok((await enableRecipeSource(db, enable, admin.id)).nextRunAt);
  const url = `${f.url}de/`;
  await moveRecipeSource(db, { operation: "moveSource", ...scope, url }, admin.id);
  assert.equal((await db.festivalSource.findUniqueOrThrow({ where: { id: unused.id } })).url, url);
  assert.equal(await visible(f.slug), false);
});

test("a repeated call continues after every interrupted step", async () => {
  const f = festival("interrupted");
  const source = { festivalSlug: f.slug };
  const state = async () => {
    const sources = await db.festivalSource.findMany({ where: source, select: { id: true } });
    const ids = sources.map(({ id }) => id);
    return JSON.stringify([
      (await submissions(f)).map(({ audit }) => audit.length),
      await db.festival.count({ where: { slug: f.slug } }),
      ids,
      await db.importerRecipeDraft.count({ where: { source } }),
      await db.adminAuditEntry.count({ where: { resourceKey: { in: ids } } }),
    ]);
  };
  /** Lose the connection as soon as a call has stored something. */
  const interrupted = (before: string) => {
    const connected = async () => {
      if ((await state()) !== before) throw new Error("Connection lost");
    };
    const watched =
      <Input extends unknown[], Output>(run: (...input: Input) => Promise<Output>) =>
      async (...input: Input) => {
        await connected();
        const result = await run(...input);
        await connected();
        return result;
      };
    const client = new Proxy(db, {
      get: (target, key) =>
        key === "$transaction"
          ? watched((...input: Parameters<typeof db.$transaction>) => target.$transaction(...input))
          : Reflect.get(target, key, target),
    });
    clientPools.set(client, clientPools.get(db)!);
    const prisma8 = databaseOf(client);
    Object.assign(prisma8, { transaction: watched(prisma8.transaction.bind(prisma8)) });
    return client;
  };
  const states = [await state()];
  for (;;) {
    const outcome = await f.onboard({}, interrupted(states.at(-1)!)).catch((error: Error) => error);
    if (!(outcome instanceof Error)) {
      assert.equal(outcome.status, "unchanged");
      break;
    }
    assert.equal(outcome.message, "Connection lost");
    assert.equal(await visible(f.slug), false);
    states.push(await state());
    assert(states.length < 20, "each call gets one step further");
    // The lost call still holds the slot of its page request for one minute.
    await db.importerRecipeOriginBudget.deleteMany({ where: { origin: new URL(f.url).origin } });
  }
  // Submission, stage, festival, source, draft, scope, selection and the final receipt.
  assert.equal(states.length - 1, 8);
  const [submission, ...others] = await submissions(f);
  assert.equal(others.length, 0);
  assert.deepEqual(submission.audit.map(({ action }) => action).sort(), [
    "APPROVED",
    "EDITION_LINKED",
    "NEW_FESTIVAL_STAGED",
  ]);
  const where = { source };
  assert.equal(await db.festivalSource.count({ where: source }), 1);
  assert.equal(await db.importerRecipeDraft.count({ where }), 1);
  assert.equal((await db.importerRecipeActivation.findFirstOrThrow({ where })).generation, 1);
});

/** Add a required ticket page with a size declaration. Such a pair has a database guard of its own. */
function withTicketPage({ recipe }: ReturnType<typeof festival>["command"]) {
  const program = recipe.recipe as { source: string; verification: string };
  const { city: _city, ...roles } = recipe.documentRoles as Record<string, string>;
  const child = { role: "tickets", targetPath: "/tickets", maxBytes: 1048576 };
  return {
    ...recipe,
    binding: {
      ...(recipe.binding as object),
      documentPaths: ["/", child.targetPath],
      linkedHtml: { children: [{ kind: "requiredDocument", ...child }] },
    },
    recipe: {
      ...program,
      source: `${program.source.replace("parse", "parseEntry")}
        function parse(input) {
          const [entry, { url, observedAt }] = input.documents;
          const { city, evidence, ...candidate } = parseEntry(input).candidate;
          const tickets = { ticketsUrl: url, ticketStatus: "available" };
          const { editionYear } = input;
          return { candidate: {
            ...candidate,
            ...tickets,
            evidence: [
              ...evidence.filter(({ field }) => field !== "city"),
              ...Object.keys(tickets).map((field) => ({ field, sourceUrl: url, observedAt })),
            ],
            ticketSupplement: { sourceUrl: entry.url, ticketUrl: url, editionYear },
          } };
        }`,
      verification: `${program.verification.replace("parse", "parseEntry")}
        function parse(input) {
          const [, { stepId: role, url, observedAt }] = input.documents;
          const { documents, claims, ...result } = parseEntry(input);
          const tickets = { ticketsUrl: url, ticketStatus: "available" };
          return {
            ...result,
            ordinaryAdmission: true,
            documents: [...documents, { role, url, observedAt }],
            claims: [
              ...claims.filter(({ field }) => field !== "city"),
              ...Object.entries(tickets).map(
                ([field, value]) => ({ field, value, role, excerpt: value })),
            ],
          };
        }`,
    },
    documentRoles: { ...roles, ticketsUrl: child.role, ticketStatus: child.role },
  };
}

test("a large page and a declared ticket page pass the database guards while hidden", async () => {
  const large = festival("large-page");
  const linked = festival("ticket-page");
  for (const [f, change, page] of [
    [large, {}, `${large.page()}<!--${" ".repeat(600_000)}-->`],
    [linked, { recipe: withTicketPage(linked.command) }, linked.page()],
  ] as const) {
    const first = await f.onboard(change, db, page);
    assert.equal(first.status, "completed", JSON.stringify(first));
    assert.equal(await visible(f.slug), false);
    assert.equal((await f.check(page)).result.status, "published");
    assert.equal(await visible(f.slug), true);
  }
});

test("an existing festival is found by domain, name and alias before anything is written", async () => {
  const known = `known-open-air-${run}`;
  const f = festival("other-name");
  const { festival: identity } = f.command;
  const named = (name: string) => ({
    ...identity,
    name,
    excerpt: `${name} ${year} in Sample Town, Germany`,
  });
  for (const change of [
    named(`KNOWN openair ${run} Festival`),
    { ...identity, aliases: [`Known Open Air ${run}`] },
  ])
    assert.deepEqual(await refusal(f.onboard({ festival: change })), {
      reason: "duplicateFestival",
      detail: known,
    });
  const bound = f.command.recipe.binding as Record<string, unknown>;
  // Another path or a direct subdomain may be the same site in another language.
  for (const site of [
    `https://www.known.${run}.example.test/festival/`,
    `https://www.known.${run}.example.test/fi/`,
    `https://fi.known.${run}.example.test/`,
  ]) {
    const { origin, pathname } = new URL(site);
    const binding = { ...bound, origin, entryPath: pathname, documentPaths: [pathname] };
    assert.deepEqual(
      await refusal(
        f.onboard({
          festival: { ...identity, officialUrl: site, evidenceUrl: site },
          source: { ...f.command.source, url: site },
          recipe: { ...f.command.recipe, binding },
        }),
      ),
      { reason: "duplicateFestival", detail: known },
      site,
    );
  }

  // A name from an earlier onboarding counts as an alias of that festival.
  const renamed = festival("renamed");
  const alias = `Former Title ${run}`;
  const first = await renamed.onboard({
    festival: { ...renamed.command.festival, aliases: [alias] },
  });
  assert.equal(first.status, "completed");
  assert.deepEqual(await refusal(f.onboard({ festival: named(alias) })), {
    reason: "duplicateFestival",
    detail: renamed.slug,
  });
  assert.deepEqual(
    await refusal(
      renamed.onboard({ festival: { ...renamed.command.festival, slug: `new-${run}` } }),
    ),
    { reason: "identityChanged", detail: `slug of ${renamed.slug} differs from the first call` },
  );
  assert.deepEqual(f.requests, []);
  assert.deepEqual(await submissions(f), []);
  assert.equal(await db.festival.count({ where: { slug: f.slug } }), 0);
});

test("missing rights, a wrong edition and weak evidence leave nothing behind", async () => {
  const f = festival("refused");
  const { festival: identity, recipe, source } = f.command;
  for (const actorId of [(await user("EDITOR")).id, "nobody"])
    await assert.rejects(
      onboardFestival(db, f.command, actorId, () => assert.fail("No request without rights")),
      RecipeAdministratorRequiredError,
    );
  const binding = recipe.binding as Record<string, unknown>;
  const tickets = withTicketPage(f.command);
  const evidence = (change: Partial<typeof identity>) => ({ festival: { ...identity, ...change } });
  for (const [reason, change] of [
    ["wrongEdition", { editionYear: year + 1 }],
    ["wrongEdition", { recipe: { ...recipe, binding: { ...binding, editionYear: year + 1 } } }],
    [
      "wrongEdition",
      { editionYear: 2020, recipe: { ...recipe, binding: { ...binding, editionYear: 2020 } } },
    ],
    ["evidenceEdition", evidence({ excerpt: `${f.name} 2020 in Sample Town, Germany` })],
    ["evidenceName", evidence({ excerpt: `Another event ${year} in Sample Town, Germany` })],
    ["evidenceCity", evidence({ excerpt: `${f.name} ${year} in Germany` })],
    ["evidenceCountry", evidence({ excerpt: `${f.name} ${year} in Sample Town` })],
    ["evidenceSite", evidence({ evidenceUrl: "https://other.example.test/" })],
    ["unknownCountry", evidence({ countryCode: "TV" })],
    ["wrongSource", { source: { ...source, url: "https://other.example.test/" } }],
    ["invalidRecipe", { recipe: { ...recipe, documentRoles: { startDate: "Entry page" } } }],
    ["invalidRecipe", { recipe: { ...recipe, binding: {} } }],
    [
      "invalidRecipe",
      { recipe: { ...tickets, documentRoles: { ...tickets.documentRoles, city: "entry" } } },
    ],
  ] as const)
    assert.equal((await refusal(f.onboard(change))).reason, reason);
  assert.deepEqual(f.requests, []);
  for (const [reason, change, body] of [
    ["recipeUnproven", {}, f.page(year - 1)],
    ["recipeFailed", {}, ""],
    ["needsReview", {}, f.page(year, '<p class="notice"></p>')],
    ["needsReview", evidence({ city: undefined }), f.page()],
  ] as const)
    assert.equal((await refusal(f.onboard(change, db, body))).reason, reason);
  assert.deepEqual(await submissions(f), []);
  assert.equal(await db.festival.count({ where: { slug: f.slug } }), 0);

  // Without a sign that it came from the form, a rejected submission stays a refusal.
  const submission = await db.festivalSubmission.create({
    data: {
      publicReference: randomUUID(),
      fingerprint: submissionFingerprint(f.name, year, f.url),
      name: f.name,
      editionYear: year,
      officialUrl: f.url,
      submitterHash: run,
    },
  });
  for (const [status, reason] of [
    ["PENDING", "submissionPending"],
    ["REJECTED", "submissionRejected"],
  ] as const) {
    await db.festivalSubmission.update({ where: { id: submission.id }, data: { status } });
    const detail = submission.publicReference;
    assert.deepEqual(await refusal(f.onboard()), { reason, detail });
  }
  await db.festivalSubmission.update({
    where: { id: submission.id },
    data: { status: "APPROVED" },
  });
  assert.equal((await f.onboard()).status, "completed");
});

test("the first festival of a country needs a confirmation of the reviewer", async () => {
  const f = festival("first-of-country");
  const identity = {
    ...f.command.festival,
    countryCode: "TV",
    excerpt: `${f.name} ${year} in Sample Town, Tuvalu`,
  };
  const confirmed = { ...identity, firstOfCountry: true as const };
  for (const [reason, change] of [
    ["unknownCountry", identity],
    ["unknownCountry", { ...confirmed, countryCode: "XX" }],
    // A code with a name that is not a country.
    [
      "unknownCountry",
      { ...confirmed, countryCode: "EU", excerpt: `${confirmed.excerpt}, European Union` },
    ],
    ["evidenceCountry", { ...confirmed, excerpt: `${f.name} ${year} in Sample Town` }],
  ] as const)
    assert.equal((await refusal(f.onboard({ festival: change }))).reason, reason);
  assert.deepEqual(await submissions(f), []);

  const first = await f.onboard({ festival: confirmed });
  assert.equal(first.status, "completed", JSON.stringify(first));
  const stored = await submissions(f);
  const staged = stored[0].audit.find(({ action }) => action === "NEW_FESTIVAL_STAGED");
  assert.deepEqual(staged?.detail, confirmed);
  const { country } = await db.festival.findUniqueOrThrow({ where: { slug: f.slug } });
  assert.equal(country, "Tuvalu");
  assert.deepEqual(await f.onboard({ festival: confirmed }), { ...first, status: "unchanged" });
  assert.deepEqual(await submissions(f), stored);
});

test("the submission review adds the first festival of a country once", async () => {
  const { command, name, slug, url } = festival("first-by-review");
  const { aliases: _aliases, city: _city, ...identity } = command.festival;
  const { id, publicReference } = await db.festivalSubmission.create({
    data: {
      publicReference: randomUUID(),
      fingerprint: submissionFingerprint(name, year, url),
      name,
      editionYear: year,
      officialUrl: url,
      submitterHash: run,
      status: "APPROVED",
    },
  });
  const review = (input: Parameters<typeof reviewNewFestival>[2]) =>
    reviewNewFestival(database, publicReference, input, admin.id);
  const unconfirmed = {
    ...identity,
    action: "stage" as const,
    countryCode: "NR",
    excerpt: `${name} ${year}, Науру`,
  };
  const stage = { ...unconfirmed, firstOfCountry: true as const };
  assert.equal(await review(unconfirmed), null);
  const staged = await review(stage);
  assert(staged?.state === "staged");
  assert.equal(staged.draft.firstOfCountry, true);
  assert.deepEqual(await review(stage), staged);
  const publish = { action: "publish" as const, draftId: staged.draft.id };
  const linked = await review(publish);
  assert.equal(linked?.state, "linked");
  assert.deepEqual(await review(publish), linked);
  assert.equal(await db.festivalSubmissionAudit.count({ where: { submissionId: id } }), 2);
  const { country } = await db.festival.findUniqueOrThrow({ where: { slug } });
  assert.equal(country, "Nauru");
});

test("an approved suggestion becomes the onboarding request without retyping", async (t) => {
  const lease = await claimOperationalState(databaseOf(db), `suggestion-${run}`);
  t.after(async () => {
    await lease.release();
    await db.operationalState.delete({ where: { key: lease.key } });
  });
  const f = festival("suggested");
  const { evidenceUrl, excerpt, city, ...identity } = f.command.festival;
  const stored = await storeFestivalSuggestion(
    database,
    lease,
    festivalSuggestion.parse({
      festival: identity,
      countryCodes: [identity.countryCode],
      editionYear: year,
      edition: { url: evidenceUrl, excerpt },
      genres: ["metal"],
      size: null,
      sourceUrl: "https://www.wikidata.org/wiki/Q1",
    }),
  );
  const { match: reference } = stored;
  assert.deepEqual(stored, { state: "new", match: reference });
  assert.deepEqual(await refusal(f.onboard()), { reason: "submissionPending", detail: reference });
  await decideSubmission(reference, "approve", "", admin);

  const [{ audit }] = await submissions(f);
  const suggestion = readFestivalSuggestion(audit)!;
  const { festival: found, edition, editionYear } = suggestion;
  const evidence = { evidenceUrl: edition.url, excerpt: edition.excerpt! };
  // A suggestion has no city. The reviewer adds it for a recipe that reads it.
  const request = { ...found, countryCode: found.countryCode!, ...evidence, city };
  const first = await f.onboard({ festival: request, editionYear });
  assert.equal(first.status, "completed", JSON.stringify(first));
  const [submission, ...others] = await db.festivalSubmission.findMany({ where: { name: f.name } });
  assert.equal(others.length, 0);
  assert.equal(submission.publicReference, reference);
});

test("the agent accepts a visitor's request and its onboarding closes it", async () => {
  const f = festival("visitor-request");
  const form = new Request("https://app.example.test/", {
    method: "POST",
    headers: { "x-real-ip": `2001:db8:1::${run.slice(0, 4)}` },
    body: JSON.stringify({ name: f.name, year, officialUrl: f.url }),
  });
  const { reference } = await (await sendForm(form)).json();
  const waitsFor = async () => (await readOpenRequests(database, { reference }))[0]?.step;
  assert.equal(await waitsFor(), "decide");
  const accept = {
    decision: "accept" as const,
    reason: "The organizer announced it",
    evidenceUrl: f.url,
  };
  const decide = () => decideFestivalRequest(database, reference, accept, admin.id);
  assert.deepEqual(await decide(), { status: "completed" });
  assert.equal(await waitsFor(), "finish");
  const first = await f.onboard();
  assert(first.status === "completed", JSON.stringify(first));
  assert.equal(first.visibility, "hidden");
  assert.equal(await waitsFor(), undefined, "the importer publishes the festival now");
  assert.deepEqual(await decide(), { status: "unchanged" });
  const [{ publicReference }, ...others] = await submissions(f);
  assert.deepEqual([publicReference, others.length], [reference, 0]);
});

test("a rejected form entry does not stop the operation, but a rejected request does", async () => {
  const f = festival("form-entry");
  const send = async () => {
    const body = JSON.stringify({ name: f.name, year, officialUrl: f.url });
    const headers = { "x-real-ip": `2001:db8::${run.slice(0, 4)}` };
    const form = new Request("https://app.example.test/", { method: "POST", headers, body });
    return (await sendForm(form)).json();
  };
  const { reference } = await send();
  assert.deepEqual(await refusal(f.onboard()), { reason: "submissionPending", detail: reference });
  await decideSubmission(reference, "reject", "The address is incomplete", admin);

  const first = await f.onboard();
  assert(first.status === "completed", JSON.stringify(first));
  assert.deepEqual(await f.onboard(), { ...first, status: "unchanged" });
  const own = await db.festivalSubmission.findFirstOrThrow({
    where: { name: f.name, status: "APPROVED" },
    include: { audit: { orderBy: { createdAt: "asc" } } },
  });
  assert.deepEqual(own.audit[0].detail, {
    source: "festival-onboarding",
    rejectedSubmission: reference,
  });
  assert.equal(own.audit.at(-1)?.action, "EDITION_LINKED");

  // The entry stays as the editor left it, and the form still finds it.
  assert.deepEqual(await send(), { accepted: true, reference, duplicate: true });
  const [entry] = await submissions(f);
  assert.equal(entry.publicReference, reference);
  assert.equal(entry.status, "REJECTED");

  // A rejection of the operation itself is final, with and without an earlier form entry.
  const other = festival("rejected-request");
  assert.equal((await other.onboard()).status, "completed");
  const [request] = await submissions(other);
  for (const [{ onboard }, { id, publicReference }] of [
    [f, own],
    [other, request],
  ] as const) {
    await db.festivalSubmission.update({ where: { id }, data: { status: "REJECTED" } });
    assert.deepEqual(await refusal(onboard()), {
      reason: "submissionRejected",
      detail: publicReference,
    });
  }
});

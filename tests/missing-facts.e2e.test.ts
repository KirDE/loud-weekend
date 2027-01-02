import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { Prisma } from "@prisma/client";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AdminMissingFacts } from "../components/AdminMissingFacts.tsx";
import { adminTranslations, LanguageProvider } from "../components/LanguageProvider.tsx";
import { missingFactDiagnostics } from "../lib/ingestion/missing-facts.ts";
import { recipeSelectionAction } from "../lib/ingestion/recipes/program-selection.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { databaseOf } from "../lib/database.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const prefix = `missing-${randomUUID().slice(0, 8)}-`;
const year = 2027;
const now = new Date();

type Run = {
  status: "UNCHANGED" | "REVIEW";
  /** The evidence scope of the selected program. */
  scope?: Prisma.InputJsonObject;
  archiveProof?: Prisma.InputJsonObject;
  years?: number[];
  reviewState?: "PENDING" | "REJECTED";
  retired?: true;
};
type Fixture = {
  edition?: Partial<Prisma.FestivalEditionCreateWithoutFestivalInput>;
  source?: Partial<Prisma.FestivalSourceUncheckedCreateInput>;
  revision?: null;
  runs?: Run[];
};

const slugOf = (name: string) => prefix + name;
const urlOf = (name: string) => `https://${slugOf(name)}.example.test/`;

async function addEdition(name: string, { edition, source, revision, runs = [] }: Fixture) {
  const festivalSlug = slugOf(name);
  const url = urlOf(name);
  const { id: festivalId, editions } = await db.festival.create({
    data: {
      slug: festivalSlug,
      name,
      country: "Test",
      countryCode: "DE",
      officialUrl: url,
      genres: [],
      editions: {
        create: {
          year,
          status: "TBA",
          ticketStatus: "UNKNOWN",
          recordState: "CURRENT",
          completeness: "TBA",
          sourceUpdatedAt: now,
          ...edition,
        },
      },
    },
    select: { id: true, editions: { select: { id: true } } },
  });
  if (!source) return;
  const editionId = editions[0].id;
  const { id: sourceId } = await db.festivalSource.create({
    data: {
      festivalId,
      festivalSlug,
      editionId,
      editionYear: year,
      url,
      strategies: ["manual_review"],
      parserKey: "manual_review",
      refreshPolicy: "daily",
      cadenceSeconds: 86_400,
      configurationBackfilledAt: now,
      nextRunAt: new Date(now.getTime() + 86_400_000),
      ...source,
    },
  });
  const pair = { sourceId, revision: 1 };
  await db.importerRecipeDraft.create({ data: { ...pair, editionId, binding: {}, recipe: {} } });
  await db.importerRecipeActivation.create({
    data: { ...pair, ...(revision === null && { revision }), generation: runs.length || 1 },
  });
  for (const [index, run] of runs.entries()) await addRun(pair, { festivalSlug, url }, index, run);
}

/** One completed run under its own selection, each a minute later than the run before. */
async function addRun(
  pair: { sourceId: string; revision: number },
  { festivalSlug, url }: { festivalSlug: string; url: string },
  index: number,
  { status, scope, archiveProof, years, reviewState = "PENDING", retired }: Run,
) {
  const generation = index + 1;
  const endedAt = new Date(now.getTime() - 3_600_000 + index * 60_000);
  await db.adminAuditEntry.create({
    data: {
      actorLabel: "test",
      action: recipeSelectionAction,
      resourceKey: pair.sourceId,
      afterValue: {
        generation,
        ...(scope && { programProof: { authority: { evidenceAuthority: scope } } }),
        ...(archiveProof && { archiveProof }),
      },
    },
  });
  const pin = { id: randomUUID(), ...pair, generation, claimedAt: endedAt };
  await db.recipeAttemptPin.create({ data: pin });
  const capture = await db.importerRecipeCaptureRun.create({
    data: {
      ...pair,
      pinId: pin.id,
      recordedBy: "test",
      recordedAt: endedAt,
      expiresAt: new Date(now.getTime() + 86_400_000),
      manifest: {},
      manifestSha256: "0".repeat(64),
    },
  });
  const run = { create: { schemaVersion: 1, trigger: "TEST" as const, sourceCommit: "test" } };
  const attempt = await db.ingestionAttempt.create({
    data: {
      run,
      ...(!retired && { recipeCapture: { connect: { id: capture.id } } }),
      festivalSlug,
      requestedUrl: url,
      httpStatus: 200,
      startedAt: endedAt,
      endedAt,
      durationMs: 0,
      parserVersions: {},
      status,
    },
  });
  await db.ingestionCandidate.create({
    data: {
      runId: attempt.runId,
      attemptId: attempt.id,
      festivalSlug,
      schemaVersion: 1,
      sourceYear: year,
      normalized: years ? { observedEditionYears: years } : {},
      warnings: [],
      publishable: false,
      reviewState,
    },
  });
}

const holdingPage: Run = {
  status: "UNCHANGED",
  scope: { storedVerification: { noAnnouncement: true } },
  years: [],
};
const dates = { startDate: new Date("2027-07-07"), endDate: new Date("2027-07-10") };
const withAct = (slug: string) => {
  const facts = { identityState: "UNRESOLVED" as const, recentSetlists: [], freshness: {} };
  const artist = { create: { slug: prefix + slug, name: slug, ...facts } };
  return { lineup: { create: { artist, billing: "LINEUP" as const, position: 0 } } };
};

/** One synthetic edition per state. The key is the festival, the value names the expected reason. */
const editions: Record<string, Fixture & { reason?: keyof typeof adminTranslations.en }> = {
  "without-source": { reason: "sourceMissing" },
  "retired-source": { source: { enabled: false }, reason: "sourceMissing" },
  deselected: { source: {}, revision: null, runs: [holdingPage], reason: "recipeMissing" },
  incomplete: { source: { cadenceSeconds: null }, reason: "recipeMissing" },
  failing: { source: { consecutiveFailures: 1 }, runs: [holdingPage], reason: "checkFailed" },
  "never-run": { source: {}, reason: "neverChecked" },
  moved: {
    source: { url: `${urlOf("moved")}new` },
    runs: [holdingPage],
    reason: "neverChecked",
  },
  "other-year": {
    source: {},
    runs: [{ status: "REVIEW", years: [year - 1] }],
    reason: "otherEditionRead",
  },
  "archive-program": {
    source: {},
    runs: [{ status: "UNCHANGED", scope: { archiveOnly: true }, years: [] }],
    reason: "otherEditionRead",
  },
  "archive-recipe": {
    source: {},
    runs: [{ status: "UNCHANGED", archiveProof: { version: 1 } }],
    reason: "otherEditionRead",
  },
  "holding-page": {
    source: {},
    runs: [{ status: "REVIEW" }, holdingPage],
    reason: "nothingAnnounced",
  },
  pending: {
    source: {},
    runs: [holdingPage, { ...holdingPage, status: "REVIEW" }],
    reason: "resultPending",
  },
  // None of these runs proves why the facts are missing.
  "dates-only": {
    edition: dates,
    source: {},
    runs: [holdingPage, { status: "UNCHANGED", scope: {}, years: [year] }],
    reason: "reasonUnknown",
  },
  rejected: {
    source: {},
    runs: [{ status: "REVIEW", reviewState: "REJECTED" }],
    reason: "reasonUnknown",
  },
  "retired-importer": {
    source: {},
    runs: [{ status: "REVIEW", retired: true }],
    reason: "reasonUnknown",
  },
  "acts-only": { edition: withAct("first-act"), reason: "sourceMissing" },
  complete: { edition: { ...dates, ...withAct("second-act") } },
  archived: { edition: { recordState: "ARCHIVED" } },
};

test("the diagnostics name what is stored about each current edition without dates or acts", async (t) => {
  t.after(async () => {
    // Recipe drafts are immutable, so their sources stay disabled in the disposable database.
    const festivalSlug = { startsWith: prefix };
    await db.festivalSource.updateMany({ where: { festivalSlug }, data: { enabled: false } });
    await db.festival.deleteMany({ where: { slug: festivalSlug } });
    await db.artist.deleteMany({ where: { slug: festivalSlug } });
    await db.$disconnect();
  });
  for (const [name, fixture] of Object.entries(editions)) await addEdition(name, fixture);

  const all = await missingFactDiagnostics(databaseOf(db));
  const listed = all.filter(({ slug }) => slug.startsWith(prefix));
  const expected = Object.entries(editions).filter(([, { reason }]) => reason);
  assert.deepEqual(
    Object.fromEntries(
      listed.map(({ slug, sources }) => [
        slug.slice(prefix.length),
        sources.map(({ reason }) => reason).join() || "sourceMissing",
      ]),
    ),
    Object.fromEntries(expected.map(([name, { reason }]) => [name, reason])),
  );
  const missing = (name: string) => {
    const { datesMissing, lineupMissing } = listed.find(({ slug }) => slug === slugOf(name))!;
    return { datesMissing, lineupMissing };
  };
  assert.deepEqual(missing("never-run"), { datesMissing: true, lineupMissing: true });
  assert.deepEqual(missing("dates-only"), { datesMissing: false, lineupMissing: true });
  assert.deepEqual(missing("acts-only"), { datesMissing: true, lineupMissing: false });

  for (const language of ["en", "de", "ru"] as const) {
    const labels = adminTranslations[language];
    const html = renderToStaticMarkup(
      createElement(LanguageProvider, {
        initialLanguage: language,
        children: createElement(AdminMissingFacts, { editions: listed }),
      }),
    );
    for (const [name, { reason }] of expected) {
      const start = html.indexOf(`<li>${slugOf(name)} ${year}: `);
      const item = html.slice(start, html.indexOf("</ul>", start));
      assert(start > 0 && item.includes(`<li>${labels[reason!]}`), `${language} ${name}`);
    }
    const reasons = new Set(expected.map(([, { reason }]) => labels[reason!]));
    assert.equal(reasons.size, 8, "each state has its own label");
  }
});

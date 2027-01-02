import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AdminMissingActs } from "../components/AdminMissingActs.tsx";
import { LanguageProvider } from "../components/LanguageProvider.tsx";
import { missingActDiagnostics } from "../lib/ingestion/missing-acts.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { databaseOf } from "../lib/database.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const prefix = `gone-${randomUUID().slice(0, 8)}-`;
const year = 2027;
const bill = ["Zorblat", "Quixfern", "Mundovar", "Ilkesta", "Pravonne"];
const artistIds = new Map<string, string>();

type Page = {
  name?: string;
  enabled?: boolean;
  /** The roster of each check, the oldest first. */
  checks: ({ lineup?: string[]; headliners?: string[] } & {
    years?: number[];
    inReview?: boolean;
  })[];
};

async function addEdition(festival: string, pages: Page[]) {
  const festivalSlug = prefix + festival;
  const { id: festivalId, editions } = await db.festival.create({
    data: {
      slug: festivalSlug,
      name: festival,
      country: "Test",
      countryCode: "DE",
      officialUrl: `https://${festivalSlug}.example.test/`,
      genres: [],
      editions: {
        create: {
          year,
          status: "PARTIAL",
          ticketStatus: "UNKNOWN",
          recordState: "CURRENT",
          completeness: "PARTIAL",
          sourceUpdatedAt: new Date(),
          lineup: {
            create: bill.map((name, position) => ({
              artistId: artistIds.get(name)!,
              billing: position ? ("LINEUP" as const) : ("HEADLINER" as const),
              position,
            })),
          },
        },
      },
    },
    select: { id: true, editions: { select: { id: true } } },
  });
  for (const { name = "", enabled = true, checks } of pages) {
    const url = `https://${festivalSlug}.example.test/${name}`;
    await db.festivalSource.create({
      data: {
        festivalId,
        festivalSlug,
        editionId: editions[0].id,
        editionYear: year,
        url,
        enabled,
        strategies: ["manual_review"],
        refreshPolicy: "daily",
      },
    });
    for (const [index, { years = [year], inReview, ...roster }] of checks.entries()) {
      const endedAt = new Date(Date.UTC(2026, 11, 20 + index));
      const attempt = await db.ingestionAttempt.create({
        data: {
          run: { create: { schemaVersion: 1, trigger: "TEST", sourceCommit: "test" } },
          festivalSlug,
          requestedUrl: url,
          startedAt: endedAt,
          endedAt,
          durationMs: 0,
          parserVersions: {},
          status: "UNCHANGED",
        },
      });
      await db.ingestionCandidate.create({
        data: {
          runId: attempt.runId,
          attemptId: attempt.id,
          festivalSlug,
          schemaVersion: 1,
          normalized: inReview ? {} : { ...roster, observedEditionYears: years },
          warnings: [],
          publishable: false,
        },
      });
    }
  }
}

test("the console lists the acts that the official pages no longer show", async (t) => {
  t.after(async () => {
    await db.festival.deleteMany({ where: { slug: { startsWith: prefix } } });
    await db.artist.deleteMany({ where: { slug: { startsWith: prefix } } });
    await db.$disconnect();
  });
  for (const [index, name] of bill.entries()) {
    const { id } = await db.artist.create({
      data: {
        slug: `${prefix}${index}`,
        name,
        aliases: name === "Quixfern" ? ["Qx Fern"] : [],
        identityState: "UNRESOLVED",
        recentSetlists: [],
        freshness: {},
      },
    });
    artistIds.set(name, id);
  }
  const [first, , third, fourth, last] = bill;
  const withoutLast = bill.slice(0, 4);
  // An alias on the page is the same act, and a later check without a roster changes nothing.
  await addEdition("one-gone", [
    {
      checks: [{ lineup: bill }, { headliners: [first], lineup: ["Qx Fern", third, fourth] }, {}],
    },
  ]);
  await addEdition("respelled", [{ checks: [{ lineup: [...withoutLast, "Pravone"] }] }]);
  await addEdition("complete", [{ checks: [{ lineup: withoutLast }, { lineup: bill }] }]);
  await addEdition("two-pages", [
    { checks: [{ lineup: withoutLast }] },
    { name: "news", checks: [{ lineup: [last] }] },
  ]);
  await addEdition("unread-page", [
    { checks: [{ lineup: withoutLast }] },
    { name: "cards", checks: [{ lineup: withoutLast }, { inReview: true }] },
  ]);
  await addEdition("new-page", [
    { checks: [{ lineup: withoutLast }] },
    { name: "cards", checks: [{ lineup: withoutLast, years: [year - 1] }] },
  ]);
  await addEdition("two-years", [
    { checks: [{ lineup: bill }, { lineup: withoutLast, years: [year - 1, year] }] },
  ]);
  await addEdition("tickets", [
    { checks: [{ lineup: withoutLast }] },
    { name: "tickets", checks: [{}] },
  ]);
  await addEdition("teaser", [{ checks: [{ lineup: bill.slice(0, 3) }] }]);
  await addEdition("other-year", [{ checks: [{ lineup: withoutLast, years: [year - 1] }] }]);
  await addEdition("retired", [{ enabled: false, checks: [{ lineup: withoutLast }] }]);

  const listed = (await missingActDiagnostics(databaseOf(db))).filter(({ slug }) =>
    slug.startsWith(prefix),
  );
  assert.deepEqual(
    listed.map(({ slug, acts, pages }) => [
      slug.slice(prefix.length),
      acts,
      pages.map(({ checkedAt }) => checkedAt.slice(0, 10)),
    ]),
    [
      ["one-gone", [{ name: last, spelling: null }], ["2026-12-21"]],
      ["respelled", [{ name: last, spelling: "Pravone" }], ["2026-12-20"]],
      ["tickets", [{ name: last, spelling: null }], ["2026-12-20"]],
    ],
  );
  for (const [language, hint] of [
    ["en", "on the page: "],
    ["de", "auf der Seite: "],
    ["ru", "на странице: "],
  ] as const) {
    const html = renderToStaticMarkup(
      createElement(LanguageProvider, {
        initialLanguage: language,
        children: createElement(AdminMissingActs, { editions: listed }),
      }),
    );
    assert.ok(html.includes(`${last} (${hint}Pravone)`), language);
  }
});

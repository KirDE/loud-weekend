import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import test from "node:test";
import { POST as submit } from "../app/api/submissions/route.ts";
import { POST as countView } from "../app/api/analytics/page-view/route.ts";
import { db } from "./support/db.ts";
import { plainPages } from "../lib/page-view-path.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
process.env.SUBMISSION_HASH_SALT = "synthetic-submission-salt";
const day = new Date();
day.setUTCHours(0, 0, 0, 0);

// The audit of a submission cannot be deleted, so older rows leave the limits by their age.
test.beforeEach(() => db.festivalSubmission.updateMany({ data: { submittedAt: new Date(0) } }));
test.after(() => db.$disconnect());

const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request("https://example.test/", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
const submission = (values = {}) => ({
  name: `Synthetic Intake ${randomUUID()}`,
  year: 2027,
  officialUrl: "https://festival.example.test/",
  notes: "",
  website: "",
  ...values,
});
const statuses = (responses: Response[]) => responses.map(({ status }) => status);

test("parallel submissions of different visitors are all stored", async () => {
  const responses = await Promise.all(
    Array.from({ length: 8 }, (_, index) =>
      submit(post(submission(), { "x-real-ip": `192.0.2.${index + 1}` })),
    ),
  );
  assert.deepEqual(statuses(responses), Array(8).fill(201));
});

test("a client cannot leave its limit with its own X-Forwarded-For value", async () => {
  const responses = [];
  for (let index = 0; index < 6; index += 1)
    responses.push(
      await submit(
        post(submission(), {
          "x-forwarded-for": `198.51.100.${index}, 203.0.113.7`,
          "x-real-ip": "203.0.113.7",
        }),
      ),
    );
  assert.deepEqual(statuses(responses), [201, 201, 201, 201, 201, 429]);
  const other = await submit(post(submission(), { "x-real-ip": "203.0.113.8" }));
  assert.equal(other.status, 201);
});

test("all visitors together can store 100 submissions per hour", async () => {
  const row = (index: number, submittedAt: Date) => ({
    publicReference: randomUUID(),
    fingerprint: randomUUID(),
    name: "Synthetic Intake",
    editionYear: 2027,
    officialUrl: "https://festival.example.test/",
    submitterHash: `synthetic-${index}`,
    submittedAt,
  });
  await db.festivalSubmission.createMany({
    data: [
      row(100, new Date(Date.now() - 3_700_000)),
      ...Array.from({ length: 99 }, (_, index) => row(index, new Date())),
    ],
  });
  const last = await submit(post(submission(), { "x-real-ip": "192.0.2.20" }));
  const refused = await submit(post(submission(), { "x-real-ip": "192.0.2.21" }));
  assert.deepEqual(statuses([last, refused]), [201, 429]);
});

test("oversized and unreadable submissions are refused before they are stored", async () => {
  const before = await db.festivalSubmission.count();
  const long = "a".repeat(2_100);
  const responses = [
    await submit(post(submission({ officialUrl: `https://festival.example.test/?${long}` }))),
    await submit(
      post(submission({ officialUrl: `https://festival.example.test/?${"a".repeat(9_000)}` })),
    ),
    await submit(post(null)),
  ];
  assert.deepEqual(statuses(responses), [422, 413, 400]);
  assert.equal(await db.festivalSubmission.count(), before);
});

test("page views get a row for every real page and one shared row for all other paths", async (t) => {
  const slug = `synthetic-intake-${randomUUID()}`;
  const festival = await db.festival.create({
    data: {
      slug,
      name: "Synthetic Intake",
      country: "Fixture",
      countryCode: "QX",
      officialUrl: "https://festival.example.test/",
      genres: [],
      editions: {
        create: {
          year: 2093,
          status: "TBA",
          completeness: "TBA",
          recordState: "CURRENT",
          ticketStatus: "UNKNOWN",
          sourceUpdatedAt: new Date(),
        },
      },
    },
  });
  const artist = await db.artist.create({
    data: { slug, name: slug, identityState: "UNRESOLVED", recentSetlists: [], freshness: {} },
  });
  await db.analyticsDaily.deleteMany({ where: { day } });
  const source = await db.festivalSource.create({
    data: {
      festivalSlug: slug,
      editionYear: 2093,
      url: "https://festival.example.test/",
      strategies: [],
      refreshPolicy: "daily",
      enabled: false,
    },
  });
  t.after(async () => {
    await db.analyticsDaily.deleteMany({ where: { day } });
    await db.festivalSource.delete({ where: { id: source.id } });
    await db.festival.delete({ where: { id: festival.id } });
    await db.artist.delete({ where: { id: artist.id } });
  });
  const view = async (path: string) => {
    const response = await countView(
      post({ path, locale: "de" }, { "x-lw-analytics-consent": "1" }),
    );
    assert.equal(response.status, 204, path);
  };

  const pages = [
    "/",
    "/about/",
    "/planner/artists/",
    "/artists/",
    `/festivals/${slug}/`,
    `/festivals/${slug}/2093/`,
    `/artists/${slug}/`,
    "/editions/2093/",
    "/guides/germany/",
    "/countries/qx/",
    "/months/07/",
    `/admin/sources/${source.id}/`,
  ];
  for (const path of pages) await view(path);
  for (const spelling of ["/about", "/about//"]) await view(spelling);
  const unknown = [
    `/${"z".repeat(480)}/`,
    // Pages that were open during the change of the addresses can still report one with a language.
    "/de/about/",
    "/festivals/",
    `/festivals/${slug}-unknown/`,
    `/festivals/${slug}/2094/`,
    `/festivals/${slug}/2093/extra/`,
    `/artists/${slug}-unknown/`,
    "/editions/2094/",
    "/guides/unknown/",
    "/countries/QX/",
    "/countries/qy/",
    "/months/13/",
    "/admin/sources/",
    "/admin/sources/unknown/",
    "/festivals/\0/",
  ];
  await Promise.all(unknown.map(view));

  const rows = await db.analyticsDaily.findMany({
    where: { day },
    select: { path: true, views: true },
  });
  assert.deepEqual(Object.fromEntries(rows.map(({ path, views }) => [path, views])), {
    ...Object.fromEntries(pages.map((path) => [path, path === "/about/" ? 3 : 1])),
    "/other/": unknown.length,
  });
});

test("the list of pages with their own row follows the routes of the application", () => {
  const routes = readdirSync("app", { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith("page.tsx"))
    .map((file) => file.replaceAll("\\", "/").replace(/\/?page\.tsx$/, ""));
  const unique = [...new Set(routes)].sort();
  assert.deepEqual(
    unique.filter((route) => !route.includes("[")),
    plainPages.toSorted(),
  );
  // Shared plans never report a view. A new address with a parameter needs a check in isPage.
  assert.deepEqual(
    unique.filter((route) => route.includes("[")),
    [
      "admin/sources/[id]",
      "artists/[slug]",
      "countries/[code]",
      "editions/[year]",
      "festivals/[slug]",
      "festivals/[slug]/[year]",
      "guides/[topic]",
      "months/[month]",
      "share/[slug]",
    ],
  );
});

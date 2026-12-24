// test-suite: persistence-db
import { createPrismaClient } from "../lib/prisma-client.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { Prisma } from "@prisma/client";
import { claimOperationalState } from "../lib/catalog/operational-state.ts";
import { importTimetable } from "../lib/catalog/timetable-import.ts";
const url = process.env.DATABASE_URL;
if (!url || !/(?:test|integration)/i.test(new URL(url).pathname))
  throw new Error("Disposable test/integration DATABASE_URL required");
const db = createPrismaClient();
const other = createPrismaClient();
const slug = "synthetic-persistence-test";
test.before(async () => {
  const models = Prisma.dmmf.datamodel.models;
  assert.ok(
    models.some((model) => model.name === "OperationalState"),
    "Generate Prisma client before E2E",
  );
  assert.ok(
    models
      .find((model) => model.name === "CatalogPlaylistRefresh")
      ?.fields.some((field) => field.name === "desiredPlan"),
  );
  await db.$queryRaw`SELECT key FROM "OperationalState" LIMIT 0`;
  await db.$queryRaw`SELECT "desiredPlan" FROM "CatalogPlaylistRefresh" LIMIT 0`;
});

test.after(async () => {
  await db.ingestionNotificationOutbox.deleteMany({
    where: { publication: { festivalSlug: slug } },
  });
  await db.festival.deleteMany({ where: { slug } });
  await db.$executeRaw`DELETE FROM "OperationalState" WHERE key = 'synthetic-persistence-test'`;
  await db.$disconnect();
  await other.$disconnect();
});
test("operational checkpoint survives release and only one owner writes", async () => {
  const first = await claimOperationalState(db, slug);
  await assert.rejects(() => claimOperationalState(other, slug), /already running/);
  await first.save({ schemaVersion: 1, progress: 4 });
  await first.release();
  const second = await claimOperationalState(other, slug);
  assert.deepEqual(second.payload, { schemaVersion: 1, progress: 4 });
  await assert.rejects(() => first.save({ progress: 99 }), /lease lost/);
  await second.release();
});
test("a job that a deployment stops releases its lease for the next start", async (t) => {
  const key = "artist-identities";
  // The first provider request reports that the job is running, and never ends.
  const provider = `globalThis.fetch = () => new Promise(() => {
    console.log("running");
    setInterval(() => {}, 1000);
  });`;
  const start = async () => {
    const job = spawn(
      process.execPath,
      [
        `--import=data:text/javascript,${encodeURIComponent(provider)}`,
        "scripts/resolve-artist-identities.mjs",
      ],
      {
        env: {
          ...process.env,
          SPOTIFY_CREDENTIALS_PATH: "",
          SPOTIFY_CLIENT_ID: "synthetic",
          SPOTIFY_CLIENT_SECRET: "synthetic",
        },
        stdio: ["ignore", "pipe", "inherit"],
      },
    );
    t.after(() => job.kill("SIGKILL"));
    const closed = once(job, "close");
    const [output] = await Promise.race([once(job.stdout, "data"), closed]);
    assert.equal(String(output), "running\n");
    return async () => {
      job.kill("SIGTERM");
      await closed;
    };
  };
  t.after(() => db.operationalState.deleteMany({ where: { key } }));

  const stop = await start();
  await assert.rejects(() => claimOperationalState(db, key), /already running/);
  await stop();
  const stopAgain = await start();
  await assert.rejects(() => claimOperationalState(db, key), /already running/);
  await stopAgain();
});
test("reviewed timetable preview, apply and repeat have count/hash parity; unsafe input preserves rows", async () => {
  await db.festival.create({
    data: {
      slug,
      name: "Synthetic festival",
      country: "Test",
      countryCode: "DE",
      genres: [],
      officialUrl: "https://example.test/",
      editions: {
        create: {
          year: 2027,
          startDate: new Date("2027-06-01"),
          endDate: new Date("2027-06-02"),
          status: "TBA",
          ticketStatus: "UNKNOWN",
          recordState: "CURRENT",
          completeness: "TBA",
          sourceUpdatedAt: new Date("2026-01-01"),
        },
      },
    },
  });
  const input = {
    festivalSlug: slug,
    editionYear: 2027,
    entries: [
      {
        date: "2027-06-01",
        stage: "Synthetic stage",
        start: "12:00",
        artist: "Synthetic artist",
        timeZone: "Europe/Berlin",
        status: "scheduled" as const,
        sourceUrl: "https://example.test/timetable",
        observedAt: "2026-01-01T00:00:00Z",
      },
    ],
  };
  const preview = await importTimetable(db, input);
  assert.equal(preview.changed, 1);
  assert.equal(preview.beforeCount, 0);
  const applied = await importTimetable(db, input, false);
  assert.equal(applied.afterHash, preview.afterHash);
  const repeat = await importTimetable(db, input, false);
  assert.equal(repeat.changed, 0);
  assert.equal(repeat.beforeHash, repeat.afterHash);
  await assert.rejects(
    () => importTimetable(db, { ...input, entries: [] }, false),
    /removal review/,
  );
  await assert.rejects(() =>
    importTimetable(
      db,
      { ...input, entries: [{ ...input.entries[0], date: "2026-06-01" }] },
      false,
    ),
  );
  assert.equal((await importTimetable(db, input)).changed, 0);
});

test("the database refuses a second current edition and an end date before the start", async () => {
  const edition = {
    status: "TBA",
    ticketStatus: "UNKNOWN",
    completeness: "TBA",
    sourceUpdatedAt: new Date("2026-01-01"),
  } as const;
  const { id: festivalId } = await db.festival.create({
    data: {
      slug: `${slug}-editions`,
      name: "Synthetic edition constraints",
      country: "Test",
      countryCode: "DE",
      officialUrl: "https://example.test/",
      editions: {
        create: [
          { ...edition, year: 2026, recordState: "ARCHIVED" },
          { ...edition, year: 2027, recordState: "CURRENT" },
          { ...edition, year: 2028, recordState: "TRACKING" },
        ],
      },
    },
  });
  const update = (year: number, data: Prisma.FestivalEditionUpdateInput) =>
    db.festivalEdition.update({ where: { festivalId_year: { festivalId, year } }, data });
  const day = (date: string | null) => date && new Date(date);
  try {
    for (const year of [2026, 2028])
      await assert.rejects(update(year, { recordState: "CURRENT" }), { code: "P2002" });
    await db.$transaction([
      update(2027, { recordState: "ARCHIVED" }),
      update(2028, { recordState: "CURRENT" }),
    ]);

    for (const [startDate, endDate] of [
      ["2028-06-01", "2028-06-03"],
      ["2028-06-03", "2028-06-03"],
      ["2028-06-04", null],
      [null, "2028-06-02"],
      [null, null],
    ])
      await update(2028, { startDate: day(startDate), endDate: day(endDate) });
    for (const year of [2027, 2028])
      await assert.rejects(
        update(year, { startDate: day("2028-06-03"), endDate: day("2028-06-02") }),
        /FestivalEdition_date_order_check/,
      );
  } finally {
    await db.festival.delete({ where: { id: festivalId } });
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { seedCatalog } from "./support/seed-catalog.ts";
import { catalogSeed } from "./support/catalog.ts";
import { watchStatements } from "./support/shared-connection.ts";
import { readNearArtists } from "../lib/catalog/artist-near-names.ts";
import { databaseOf } from "../lib/database.ts";
import { addArtistAliases } from "../lib/catalog/artist-alias-repository.ts";
import { evaluateCandidate } from "../lib/ingestion/policy.ts";
import { addSeparateArtist } from "../lib/catalog/new-artist.ts";
import { publishAdminFestivalChange } from "../lib/catalog/publication.ts";
import { readRecipeCatalogueContext } from "../lib/ingestion/recipes/catalogue-context.ts";
import { planProgramCandidate } from "../lib/ingestion/recipes/program-candidate-plan.ts";
import { publishStaged, stageCandidate } from "./support/staged-candidate.ts";
requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const other = createPrismaClient();
const input = {
  slug: "sample-artist",
  aliases: ["Alternate Name", "別名"],
  actorLabel: "alias-test",
  evidence: "https://official.example.test/verified",
};
test.before(async () => {
  await seedCatalog(db, catalogSeed);
  await db.artist.deleteMany({ where: { slug: "archived-other" } });
});
test.after(async () => {
  await seedCatalog(db, catalogSeed);
  await db.artist.deleteMany({ where: { slug: "archived-other" } });
  await other.$disconnect();
  await db.$disconnect();
});
function result(name) {
  const fetchedAt = new Date().toISOString();
  return {
    schemaVersion: 1,
    festivalSlug: "synthetic-fest",
    sourceUrl: "https://festival.example.test/",
    fetchedAt,
    changes: [{ kind: "headliner_added", field: "headliners", after: name, reviewRequired: false }],
    candidate: {
      schemaVersion: 1,
      festivalSlug: "synthetic-fest",
      sourceUrl: "https://festival.example.test/",
      fetchedAt,
      startDate: "2027-06-10",
      headliners: [name],
      warnings: [],
      observedEditionYears: [2027],
      evidence: [
        {
          field: "headliners",
          sourceUrl: "https://festival.example.test/",
          observedAt: fetchedAt,
          excerpt: name,
        },
      ],
    },
    publishable: true,
    reviewReasons: [],
  };
}
test("verified aliases survive independent client read, audit once and leave facts/providers unchanged", async () => {
  const before = await db.lineupEntry.findMany({ orderBy: { id: "asc" } });
  const jobs = await db.catalogPlaylistRefresh.count();
  const auditsBefore = await db.adminAuditEntry.count({
    where: { action: "artist.aliases.add", resourceKey: input.slug },
  });
  const first = await addArtistAliases(databaseOf(db), input);
  assert.equal(first.changed, true);
  const stored = await other.artist.findUniqueOrThrow({ where: { slug: input.slug } });
  assert.deepEqual(stored.aliases, input.aliases);
  assert.equal(stored.name, "Sample Artist");
  assert.equal(stored.id, first.id);
  assert.equal((await addArtistAliases(databaseOf(db), input)).changed, false);
  assert.equal(
    await db.adminAuditEntry.count({
      where: { action: "artist.aliases.add", resourceKey: input.slug },
    }),
    auditsBefore + 1,
  );
  assert.deepEqual(await db.lineupEntry.findMany({ orderBy: { id: "asc" } }), before);
  assert.equal(await db.catalogPlaylistRefresh.count(), jobs);
  const c = result("Alternate Name").candidate;
  const evaluated = evaluateCandidate(catalogSeed.festivals[0], c, await other.artist.findMany());
  assert.deepEqual(evaluated.changes, []);
  assert.deepEqual(evaluated.reviewReasons, []);
});
test("collision and invalid input roll back aliases and audit atomically", async () => {
  await db.artist.create({
    data: {
      slug: "archived-other",
      name: "Other Identity",
      aliases: ["Taken Name"],
      genres: [],
      identityState: "UNRESOLVED",
      topTracks: [],
      recentSetlists: [],
      freshness: {},
    },
  });
  const before = await db.artist.findUniqueOrThrow({ where: { slug: input.slug } });
  const audits = await db.adminAuditEntry.count();
  for (const alias of ["Other Identity", "Taken Name"])
    await assert.rejects(
      addArtistAliases(databaseOf(db), { ...input, aliases: ["Safe Name", alias] }),
      /collision/,
    );
  await assert.rejects(addArtistAliases(databaseOf(db), { ...input, aliases: [""] }), /Invalid/);
  await assert.rejects(addArtistAliases(databaseOf(db), { ...input, evidence: "" }), /evidence/);
  assert.deepEqual(
    (await db.artist.findUniqueOrThrow({ where: { slug: input.slug } })).aliases,
    before.aliases,
  );
  assert.equal(await db.adminAuditEntry.count(), audits);
});
test("publication through a Unicode alias reuses artist ID, no duplicates or provider jobs", async () => {
  const count = await db.artist.count();
  const jobs = await db.catalogPlaylistRefresh.count();
  const value = result("別名");
  const attempt = await stageCandidate(db, value);
  const published = await publishStaged(db, {
    attemptId: attempt.id,
    result: value,
    sourceCommit: "alias-test",
  });
  assert.equal(published, null);
  assert.equal(await db.artist.count(), count);
  assert.equal(await db.catalogPlaylistRefresh.count(), jobs);
  const entries = await db.lineupEntry.findMany({
    where: { edition: { recordState: "CURRENT", festival: { slug: "synthetic-fest" } } },
    include: { artist: true },
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].artist.slug, "sample-artist");
});
test("replacement rosters reject duplicate alias IDs before any lineup writes", async () => {
  const before = await db.lineupEntry.findMany({ orderBy: { id: "asc" } });
  const jobs = await db.catalogPlaylistRefresh.count();
  await assert.rejects(
    databaseOf(db).transaction((tx) =>
      publishAdminFestivalChange(tx, {
        actorLabel: "alias-test",
        change: {
          id: "alias-duplicate-review",
          resourceKey: "synthetic-fest",
          field: "headliners",
          beforeValue: ["Sample Artist"],
          afterValue: ["Alternate Name", "別名"],
          sourceEvidence: null,
          parserRunId: null,
        },
      }),
    ),
    /duplicate alias/,
  );
  assert.deepEqual(await db.lineupEntry.findMany({ orderBy: { id: "asc" } }), before);
  assert.equal(await db.catalogPlaylistRefresh.count(), jobs);
});
test("valid aliases beat unrelated derived slugs and a roster reads identities only once", async () => {
  await db.artist.update({
    where: { slug: "archived-other" },
    data: { slug: "a-b", name: "A B", aliases: [] },
  });
  const measured = createPrismaClient();
  try {
    await addArtistAliases(databaseOf(db), { ...input, aliases: ["A/B"] });
    let reads = 0;
    watchStatements(measured, (text) => {
      if (/^select .*"aliases".* from "public"."Artist"$/is.test(text)) reads++;
      return () => {};
    });
    const value = result("A/B");
    value.candidate.headliners.push("Other New Act");
    value.changes.push({
      kind: "headliner_added",
      field: "headliners",
      after: "Other New Act",
      reviewRequired: false,
    });
    const attempt = await stageCandidate(db, value);
    await publishStaged(measured, {
      attemptId: attempt.id,
      result: value,
      sourceCommit: "alias-test",
    });
    assert.equal(reads, 1);
    const entries = await db.lineupEntry.findMany({
      where: { edition: { recordState: "CURRENT", festival: { slug: "synthetic-fest" } } },
      include: { artist: true },
    });
    assert.deepEqual(entries.map((e) => e.artist.slug).sort(), ["other-new-act", "sample-artist"]);
  } finally {
    await measured.$disconnect();
    await seedCatalog(db, catalogSeed);
    await db.artist.deleteMany({ where: { slug: "other-new-act" } });
    await db.artist.update({
      where: { slug: "a-b" },
      data: { slug: "archived-other", name: "Other Identity" },
    });
    await addArtistAliases(databaseOf(db), input);
  }
});
test("Unicode-normalized registration collision rolls back audit", async () => {
  await db.artist.update({ where: { slug: "archived-other" }, data: { name: "Beyoncé" } });
  const count = await db.adminAuditEntry.count();
  await assert.rejects(
    addArtistAliases(databaseOf(db), { ...input, aliases: ["Beyonce\u0301"] }),
    /collision/,
  );
  assert.equal(await db.adminAuditEntry.count(), count);
});
test("persisted observed artist list retains the exact extracted alias", async () => {
  const c = result("別名").candidate;
  const evaluated = evaluateCandidate(catalogSeed.festivals[0], c, await other.artist.findMany());
  const attempt = await stageCandidate(db, evaluated);
  const stored = await other.ingestionCandidate.findUniqueOrThrow({
    where: { attemptId: attempt.id },
  });
  assert.deepEqual(stored.normalized.headliners, ["別名"]);
});
test("publication refuses alias-driven cross-billing changes and global collisions", async () => {
  let value = result("Alternate Name");
  value.candidate.headliners = undefined;
  value.candidate.lineup = ["Alternate Name"];
  value.candidate.evidence[0].field = "lineup";
  value.changes = [
    { kind: "artist_added", field: "lineup", after: "Alternate Name", reviewRequired: false },
  ];
  let attempt = await stageCandidate(db, value);
  await assert.rejects(
    publishStaged(db, {
      attemptId: attempt.id,
      result: value,
      sourceCommit: "alias-test",
    }),
    /Ambiguous billing/,
  );
  await db.artist.update({
    where: { slug: "archived-other" },
    data: { aliases: { push: "Alternate Name" } },
  });
  value = result("Alternate Name");
  attempt = await stageCandidate(db, value);
  await assert.rejects(
    publishStaged(db, {
      attemptId: attempt.id,
      result: value,
      sourceCommit: "alias-test",
    }),
    /Ambiguous artist identity/,
  );
});

test("a canonical addition accepts an unambiguous alias in both raw observations", async () => {
  const name = "Other Identity";
  const alias = "Other Recorded Billing";
  const artist = await db.artist.update({
    where: { slug: "archived-other" },
    data: { name, aliases: [alias] },
  });
  try {
    const value = result(alias);
    value.changes[0].after = name;
    const attempt = await stageCandidate(db, value);
    const publication = await publishStaged(db, {
      attemptId: attempt.id,
      result: value,
      sourceCommit: "alias-test",
    });
    assert.ok(publication);
    const entry = await db.lineupEntry.findFirstOrThrow({
      where: { artistId: artist.id, edition: { festival: { slug: value.festivalSlug } } },
    });
    assert.equal(entry.billing, "HEADLINER");
    const saved = await db.ingestionCandidate.findUniqueOrThrow({
      where: { attemptId: attempt.id },
    });
    assert.deepEqual(saved.normalized.headliners, [alias]);
  } finally {
    await seedCatalog(db, catalogSeed);
  }
});

test("a confirmed separate act is published with the rest of the held bill", async () => {
  const name = "Sámple Artist";
  const bill = ["Unrelated New Act", name];
  const check = () =>
    db.$transaction(async (tx) => {
      const { id } = await tx.festivalEdition.findFirstOrThrow({
        where: { recordState: "CURRENT", festival: { slug: "synthetic-fest" } },
      });
      const { candidate } = result(name);
      const { headliners: _headliners, startDate: _startDate, ...facts } = candidate;
      const { result: value } = await planProgramCandidate(
        tx,
        await readRecipeCatalogueContext(tx, id, 4),
        {
          ...facts,
          lineup: bill,
          artistListMode: "additive",
          evidence: [{ ...candidate.evidence[0], field: "lineup" }],
        },
      );
      return value;
    });
  const listed = async () =>
    (await readNearArtists(databaseOf(db))).find((group) =>
      group.some(({ slug }) => slug === "sample-artist"),
    );
  const confirmation = {
    name,
    separateFrom: ["sample-artist"],
    actorLabel: "alias-test",
    evidence: input.evidence,
  };
  const artists = await db.artist.count();
  try {
    const held = await check();
    assert.equal(held.publishable, false);
    assert.deepEqual(held.reviewReasons, [`Artist name "${name}" nearly matches "Sample Artist"`]);
    for (const [change, refusal] of [
      [{ separateFrom: [] }, /sample-artist/],
      [{ separateFrom: ["sample-artist", "archived-other"] }, /sample-artist/],
      [{ name: "Sample Artist" }, /already belongs to sample-artist/],
      [{ evidence: " " }, /evidence required/],
      [{ name: "???" }, /Invalid artist name/],
    ])
      await assert.rejects(
        addSeparateArtist(databaseOf(db), { ...confirmation, ...change }),
        refusal,
      );
    assert.equal(await db.artist.count(), artists);
    assert.equal(await listed(), undefined);

    const { stdout } = await promisify(execFile)(process.execPath, [
      "scripts/near-artist-names.mjs",
      `--name=${name}`,
      "--separate-from=sample-artist",
      "--actor=alias-test",
      `--evidence=${input.evidence}`,
    ]);
    const added = JSON.parse(stdout);
    assert.equal(added.slug, "sample-artist-2");
    const audit = await db.adminAuditEntry.findFirstOrThrow({
      where: { action: "artist.separate.add", resourceKey: added.slug },
      orderBy: { createdAt: "desc" },
    });
    assert.deepEqual(audit.evidence, {
      verification: input.evidence,
      separateFrom: ["sample-artist"],
    });

    const value = await check();
    assert.deepEqual(value.reviewReasons, []);
    const attempt = await stageCandidate(db, value);
    const publication = { attemptId: attempt.id, result: value, sourceCommit: "alias-test" };
    assert.ok(await publishStaged(db, publication));
    const entries = await db.lineupEntry.findMany({
      where: { edition: { recordState: "CURRENT", festival: { slug: "synthetic-fest" } } },
      select: { artist: { select: { slug: true } } },
    });
    assert.deepEqual(entries.map(({ artist }) => artist.slug).sort(), [
      "sample-artist",
      "sample-artist-2",
      "unrelated-new-act",
    ]);
    const [known, separate, ...others] = await listed();
    assert.equal(known.name, "Sample Artist");
    assert.deepEqual(separate, {
      slug: added.slug,
      name,
      aliases: [],
      editions: ["synthetic-fest 2027"],
    });
    assert.deepEqual(others, []);
  } finally {
    await seedCatalog(db, catalogSeed);
    await db.artist.deleteMany({
      where: { slug: { in: ["sample-artist-2", "unrelated-new-act"] } },
    });
  }
});

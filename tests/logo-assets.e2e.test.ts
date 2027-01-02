import { watchStatements } from "./support/shared-connection.ts";
import { databaseOf } from "../lib/database.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { logoFixture } from "./support/logo-fixtures.ts";
import test from "node:test";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
requireLocalDisposableDatabase(process.env.DATABASE_URL);
import {
  MAX_LOGO_BYTES,
  readFestivalLogo,
  saveFestivalLogo,
  validateLogo,
} from "../lib/catalog/logo-assets.ts";
import { databaseLogoReader, serveFestivalLogo } from "../lib/catalog/logo-serving.ts";

const url = process.env.DATABASE_URL;
if (!url || !/(?:test|integration)/i.test(new URL(url).pathname)) {
  throw new Error("A disposable test/integration DATABASE_URL is required");
}
const db = createPrismaClient();
const slugs = [randomUUID(), randomUUID()].map((id) => "asset-test-" + id);
let images: Buffer[];

test.before(async () => {
  images = (
    await Promise.all([
      logoFixture(),
      logoFixture("image/png", "#884422"),
      logoFixture("image/jpeg"),
    ])
  ).map((row) => row.bytes);
  for (const slug of slugs)
    await db.festival.create({
      data: {
        slug,
        name: "Disposable asset test",
        country: "DE",
        countryCode: "DE",
        officialUrl: "https://example.org",
        genres: [],
      },
    });
});
test.after(async () => {
  await db.festival.deleteMany({ where: { slug: { in: slugs } } });
  for (const [index, image] of (images ?? []).entries()) {
    const hash = validateLogo(image, index === 2 ? "image/jpeg" : "image/png").sha256;
    await db.assetBlob.deleteMany({ where: { sha256: hash } });
  }
  await db.$disconnect();
});

test("reviewed image bytes dedupe by hash, retain immutable ETag and replace festival binding", async () => {
  const first = await saveFestivalLogo(databaseOf(db), slugs[0], images[0], "image/png");
  const second = await saveFestivalLogo(databaseOf(db), slugs[1], images[0], "image/png");
  assert.equal(first.sha256, second.sha256);
  assert.match(first.etag, /^"[0-9a-f]{64}"$/);
  assert.equal(await db.assetBlob.count({ where: { sha256: first.sha256 } }), 1);
  assert.equal((await readFestivalLogo(databaseOf(db), slugs[0]))?.etag, first.etag);
  assert.deepEqual(
    Buffer.from((await readFestivalLogo(databaseOf(db), slugs[1]))!.bytes),
    images[0],
  );
  const replaced = await saveFestivalLogo(databaseOf(db), slugs[0], images[1], "image/png");
  assert.notEqual(replaced.etag, first.etag);
  assert.equal((await readFestivalLogo(databaseOf(db), slugs[1]))?.etag, first.etag);
  assert.equal((await readFestivalLogo(databaseOf(db), slugs[0]))?.etag, replaced.etag);
  const jpeg = await saveFestivalLogo(databaseOf(db), slugs[0], images[2], "image/jpeg");
  assert.equal(jpeg.mimeType, "image/jpeg");
  assert.equal((await readFestivalLogo(databaseOf(db), slugs[0]))?.etag, jpeg.etag);
  assert.equal((await readFestivalLogo(databaseOf(db), slugs[0]))?.mimeType, "image/jpeg");
  assert.equal(await readFestivalLogo(databaseOf(db), "does-not-exist"), null);
});

test("two independent clients save the same hash concurrently without a uniqueness race", async () => {
  const other = createPrismaClient();
  try {
    await saveFestivalLogo(databaseOf(db), slugs[1], images[1], "image/png");
    const hash = validateLogo(images[0], "image/png").sha256;
    await db.assetBlob.delete({ where: { sha256: hash } });
    assert.equal(await db.assetBlob.count({ where: { sha256: hash } }), 0);
    const [first, second] = await Promise.all([
      saveFestivalLogo(databaseOf(db), slugs[0], images[0], "image/png"),
      saveFestivalLogo(databaseOf(other), slugs[1], images[0], "image/png"),
    ]);
    assert.equal(first.sha256, second.sha256);
    assert.equal(await db.assetBlob.count({ where: { sha256: first.sha256 } }), 1);
    assert.equal((await readFestivalLogo(databaseOf(db), slugs[0]))?.sha256, first.sha256);
    assert.equal((await readFestivalLogo(databaseOf(other), slugs[1]))?.sha256, first.sha256);
  } finally {
    await other.$disconnect();
  }
});

test("invalid MIME, oversize, and malformed bytes are rejected before database writes", async () => {
  const previous = (await readFestivalLogo(databaseOf(db), slugs[0]))?.sha256;
  assert.throws(() => validateLogo(images[0], "image/jpeg"), /MIME/);
  assert.throws(() => validateLogo(images[0], "text/html" as never), /MIME/);
  assert.throws(() => validateLogo(Buffer.from("<svg><script/></svg>"), "image/png"), /MIME/);
  assert.throws(() => validateLogo(new Uint8Array(MAX_LOGO_BYTES + 1), "image/png"), /bytes/);
  await assert.rejects(saveFestivalLogo(databaseOf(db), slugs[0], images[0], "image/webp"), /MIME/);
  const row = await readFestivalLogo(databaseOf(db), slugs[0]);
  assert.equal(row?.sha256, previous);
});

test("database constraints reject invalid MIME, lengths, and SHA-256 digest", async () => {
  const valid = validateLogo(images[0], "image/png");
  await assert.rejects(
    db.assetBlob.create({
      data: {
        sha256: "a".repeat(64),
        mimeType: "image/svg+xml",
        bytes: new Uint8Array(images[0]),
        sizeBytes: valid.sizeBytes,
      },
    }),
  );
  await assert.rejects(
    db.assetBlob.create({
      data: {
        sha256: "b".repeat(64),
        mimeType: "image/png",
        bytes: new Uint8Array(images[0]),
        sizeBytes: valid.sizeBytes + 1,
      },
    }),
  );
  await assert.rejects(
    db.assetBlob.create({
      data: {
        sha256: "c".repeat(64),
        mimeType: "image/png",
        bytes: new Uint8Array(images[0]),
        sizeBytes: valid.sizeBytes,
      },
    }),
  );
  assert.equal(
    await db.assetBlob.count({
      where: { sha256: { in: ["a".repeat(64), "b".repeat(64), "c".repeat(64)] } },
    }),
    0,
  );
});

test("a preexisting hash with mismatched MIME cannot be bound", async () => {
  const hash = validateLogo(images[1], "image/png").sha256;
  const previous = (await readFestivalLogo(databaseOf(db), slugs[0]))?.sha256;
  await db.assetBlob.delete({ where: { sha256: hash } });
  try {
    await db.assetBlob.create({
      data: {
        sha256: hash,
        mimeType: "image/jpeg",
        sizeBytes: images[1].length,
        bytes: new Uint8Array(images[1]),
      },
    });
    await assert.rejects(
      saveFestivalLogo(databaseOf(db), slugs[0], images[1], "image/png"),
      /collision or corrupted/,
    );
    assert.equal((await readFestivalLogo(databaseOf(db), slugs[0]))?.sha256, previous);
  } finally {
    await db.assetBlob.deleteMany({ where: { sha256: hash } });
  }
});

test("an existing blob cannot be mutated after a festival binds to it", async () => {
  const hash = validateLogo(images[0], "image/png").sha256;
  const original = await readFestivalLogo(databaseOf(db), slugs[0]);
  await assert.rejects(
    db.assetBlob.update({
      where: { sha256: hash },
      data: { bytes: new Uint8Array(images[1]), sizeBytes: images[1].length },
    }),
  );
  await assert.rejects(
    db.assetBlob.update({
      where: { sha256: hash },
      data: { mimeType: "image/jpeg" },
    }),
  );
  assert.deepEqual(
    Buffer.from((await readFestivalLogo(databaseOf(db), slugs[0]))!.bytes),
    Buffer.from(original!.bytes),
  );
});

test("a current browser copy is confirmed from the stored hash without reading the image", async () => {
  const queries: string[] = [];
  const logged = createPrismaClient();
  watchStatements(logged, (text) => {
    queries.push(text);
    return () => {};
  });
  const file = `${slugs[0]}.png`;
  const serve = (tag?: string) => {
    queries.length = 0;
    const headers = tag ? { "If-None-Match": tag } : undefined;
    const request = new Request(`http://localhost/api/logos/${file}`, { headers });
    return serveFestivalLogo(request, file, databaseLogoReader(databaseOf(logged)));
  };
  const imageReads = () => queries.filter((query) => query.includes('"AssetBlob"')).length;
  try {
    const old = await saveFestivalLogo(databaseOf(db), slugs[0], images[0], "image/png");
    assert.equal((await serve()).status, 200);
    assert.equal(imageReads(), 1);
    const current = await serve(old.etag);
    assert.equal(current.status, 304);
    assert.equal(current.headers.get("etag"), old.etag);
    assert.ok(queries.length > 0);
    assert.equal(imageReads(), 0);
    const replacement = await saveFestivalLogo(databaseOf(db), slugs[0], images[1], "image/png");
    const replaced = await serve(old.etag);
    assert.equal(replaced.status, 200);
    assert.equal(replaced.headers.get("etag"), replacement.etag);
    assert.deepEqual(Buffer.from(await replaced.arrayBuffer()), images[1]);
  } finally {
    await logged.$disconnect();
  }
});

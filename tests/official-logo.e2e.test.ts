import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout } from "node:timers/promises";

import sharp from "sharp";
import { AdminRequestError } from "../lib/admin-request-error.ts";
import { publishAdminLogoChange } from "../lib/catalog/admin-logo-publication.ts";
import { readFestivalLogo } from "../lib/catalog/logo-assets.ts";
import {
  officialLogoInput,
  prepareOfficialLogo,
  publishOfficialLogo,
} from "../lib/catalog/official-logo.ts";
import type { Row } from "../lib/database.ts";
import { createPrismaClient, databaseOf } from "./support/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const slug = `official-logo-${randomUUID()}`;
const actor = { id: "", email: `${slug}@example.test` };

/** A mark of one colour in the middle of an empty or a filled picture. */
function logo(colour: string, { width = 300, height = 200, ground = "#00000000" } = {}) {
  const place = `x="${width / 4}" y="${height / 4}" width="${width / 2}" height="${height / 2}"`;
  const mark = `<rect ${place} fill="${colour}"/>`;
  return sharp({ create: { width, height, channels: 4, background: ground } })
    .composite([{ input: Buffer.from(`<svg width="${width}" height="${height}">${mark}</svg>`) }])
    .png()
    .toBuffer();
}
const pixel = async (bytes: Uint8Array) =>
  (await sharp(bytes).removeAlpha().raw().toBuffer()).subarray(0, 3).toString("hex");
const request = (image: Buffer, change = {}) =>
  officialLogoInput.parse({
    festivalSlug: slug,
    image: image.toString("base64"),
    pageUrl: "https://www.festival.example.test/press/",
    imageUrl: "https://cdn.example.test/logo.png",
    reason: "Logo in the header of the official site",
    ...change,
  });
const refused = (code: string) => (cause: unknown) =>
  cause instanceof AdminRequestError && cause.code === code;

test.before(async () => {
  await db.festival.create({
    data: {
      slug,
      name: "Official logo test",
      country: "DE",
      countryCode: "DE",
      // The catalogue accepts an official address without HTTPS. The page of the logo needs it.
      officialUrl: "http://festival.example.test/",
      genres: [],
    },
  });
  actor.id = (await db.user.create({ data: { email: actor.email, role: "ADMIN" } })).id;
});
test.after(async () => {
  // The audit is append-only, so its entries and their actor stay.
  await db.festival.deleteMany({ where: { slug } });
  await db.$disconnect();
});

test("a logo that one theme would swallow gets the ground of the other theme", async () => {
  for (const [colour, ground, corner] of [
    ["#000000", "light", "ffffff"],
    ["#ffffff", "dark", "23251f"],
    ["#e03020", null, "e03020"],
  ] as const) {
    const prepared = await prepareOfficialLogo(await logo(colour));
    assert.equal(prepared.ground, ground, colour);
    assert.equal(await pixel(prepared.bytes), corner, colour);
  }
  const chosen = await prepareOfficialLogo(await logo("#e03020"), "dark");
  assert.deepEqual([chosen.ground, await pixel(chosen.bytes)], ["dark", "23251f"]);
  assert.equal((await prepareOfficialLogo(await logo("#000000"), "none")).ground, null);
  // An opaque picture keeps its border, a transparent one loses it.
  const opaque = await prepareOfficialLogo(await logo("#ffffff", { ground: "#000000" }));
  assert.deepEqual([opaque.ground, await pixel(opaque.bytes)], [null, "000000"]);
  const size = async (bytes: Uint8Array) => {
    const { width, height } = await sharp(bytes).metadata();
    return [width, height];
  };
  assert.deepEqual(await size(opaque.bytes), [300, 200]);
  assert.deepEqual(
    await size((await prepareOfficialLogo(await logo("#e03020"))).bytes),
    [150, 100],
  );
  const large = await logo("#e03020", { width: 3000, height: 2000 });
  assert.deepEqual(await size((await prepareOfficialLogo(large)).bytes), [512, 341]);
  await assert.rejects(
    prepareOfficialLogo(await logo("#e03020", { width: 160, height: 100 })),
    refused("invalid_values"),
  );
});

test("a logo is published with its source and replaced only on purpose", async () => {
  const first = await publishOfficialLogo(databaseOf(db), request(await logo("#e03020")), actor);
  assert.equal(first.status, "published");
  assert.equal((await readFestivalLogo(databaseOf(db), slug))?.sha256, first.sha256);
  assert.partialDeepStrictEqual(
    await db.adminAuditEntry.findFirstOrThrow({ where: { resourceKey: slug } }),
    {
      actorId: actor.id,
      action: "FESTIVAL_LOGO_PUBLISHED",
      afterValue: { logoAssetHash: first.sha256 },
      metadata: {
        pageUrl: "https://www.festival.example.test/press/",
        imageUrl: "https://cdn.example.test/logo.png",
        ground: null,
      },
    },
  );
  const again = await publishOfficialLogo(databaseOf(db), request(await logo("#e03020")), actor);
  assert.equal(again.status, "unchanged");

  const next = await logo("#3050e0");
  await assert.rejects(
    publishOfficialLogo(databaseOf(db), request(next), actor),
    refused("catalogue_conflict"),
  );
  assert.equal((await readFestivalLogo(databaseOf(db), slug))?.sha256, first.sha256);
  const replaced = await publishOfficialLogo(
    databaseOf(db),
    request(next, { replaces: first.sha256 }),
    actor,
  );
  assert.equal(replaced.status, "published");
  assert.equal((await readFestivalLogo(databaseOf(db), slug))?.sha256, replaced.sha256);
  assert.equal(await db.adminAuditEntry.count({ where: { resourceKey: slug } }), 2);
});

test("a foreign page, an unreadable file and an unknown festival are refused", async () => {
  const image = await logo("#e03020");
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="99" height="99"/></svg>';
  for (const [change, code] of [
    [{ pageUrl: "https://example.test/festival.example.test/" }, "invalid_values"],
    [{ image: Buffer.from(svg).toString("base64") }, "invalid_values"],
    [{ image: image.subarray(0, 200).toString("base64") }, "invalid_values"],
    [{ festivalSlug: "unknown-festival" }, "not_found"],
  ] as const)
    await assert.rejects(
      publishOfficialLogo(databaseOf(db), request(image, change), actor),
      refused(code),
    );
  assert.equal(await db.adminAuditEntry.count({ where: { resourceKey: slug } }), 2);
});

test("a replacement does not overwrite a draft that is approved at the same time", async () => {
  const { id: festivalId } = await db.festival.findUniqueOrThrow({ where: { slug } });
  const hashes = [];
  for (const colour of ["#aa2222", "#22aa22"]) {
    const current = (await readFestivalLogo(databaseOf(db), slug))?.sha256;
    const image = await logo(colour, { ground: "#ffffff" });
    hashes.push(
      (await publishOfficialLogo(databaseOf(db), request(image, { replaces: current }), actor))
        .sha256,
    );
  }
  const [draft, current] = hashes;
  const change = {
    field: "logoAssetHash",
    resourceKey: slug,
    beforeValue: current,
    afterValue: draft,
    sourceEvidence: { kind: "logo-draft", festivalId },
  } as unknown as Row<"AdminChange">;
  const image = await logo("#2222aa", { ground: "#ffffff" });
  let replacement: Promise<unknown> | undefined;
  await databaseOf(db).transaction(async (tx) => {
    assert.equal(await publishAdminLogoChange(tx, change), "published");
    replacement = assert.rejects(
      publishOfficialLogo(databaseOf(db), request(image, { replaces: current }), actor),
      refused("catalogue_conflict"),
    );
    // Give the replacement the time to reach the comparison.
    await setTimeout(500);
  });
  await replacement;
  assert.equal((await readFestivalLogo(databaseOf(db), slug))?.sha256, draft);
});

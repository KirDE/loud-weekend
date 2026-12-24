// test-suite: persistence-db
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { FestivalSubmissionStatus } from "@prisma/client";
import { db } from "../lib/db.ts";
import { readKnownFestivals } from "../lib/known-festivals.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);

const prefix = "known-festivals-";
const run = randomUUID().slice(0, 8);
const slug = prefix + run;
const site = (label: string) => `https://${label}.${run}.example.test/`;
// Each candidate shares only one property with the stored entry.
const byName = (name: string) => ({ name, officialUrl: site("another") });
const byAlias = (alias: string) => ({ ...byName(`Another ${run}`), aliases: [alias] });
const byAddress = (officialUrl: string) => ({ name: `Another ${run}`, officialUrl });

const removeFestivals = () => db.festival.deleteMany({ where: { slug: { startsWith: prefix } } });
await removeFestivals();
test.after(async () => {
  await removeFestivals();
  await db.$disconnect();
});

/** Store a submission of an old edition. Its audit cannot be deleted, so every value is unique. */
async function submit(
  label: string,
  status: FestivalSubmissionStatus,
  audit: { action: string; detail: object }[] = [
    { action: "SUBMITTED", detail: { source: "importer" } },
  ],
) {
  const { publicReference } = await db.festivalSubmission.create({
    data: {
      publicReference: randomUUID(),
      fingerprint: randomUUID(),
      name: `${label} ${run}`,
      editionYear: 2019,
      officialUrl: site(label.toLowerCase()),
      submitterHash: run,
      status,
      audit: { create: audit.map((entry, index) => ({ ...entry, createdAt: new Date(index) })) },
    },
  });
  return publicReference;
}
const fromForm = { action: "SUBMITTED", detail: { source: "public-form" } };
const staged = (alias: string) => ({
  action: "NEW_FESTIVAL_STAGED",
  detail: { aliases: [`${alias} ${run}`] },
});

test("a festival of the catalogue is known by its domain, its name and its submitted names", async () => {
  await db.festival.create({
    data: {
      slug,
      name: `Knówn Open-Air ${run}`,
      country: "Germany",
      countryCode: "DE",
      officialUrl: `https://www.known.${run}.example.test/festival/`,
      genres: [],
    },
  });
  await submit("Original", "APPROVED", [
    fromForm,
    staged("Former"),
    { action: "EDITION_LINKED", detail: { editionId: randomUUID(), slug, year: 2019 } },
  ]);
  // A second request for the same festival does not hide that the catalogue has it.
  await submit("Known", "PENDING");
  const { find } = await readKnownFestivals(db);
  for (const candidate of [
    byAddress(site("known")),
    byAddress(site("www.known")),
    byAddress(`${site("known")}en/tickets/`),
    byAddress(site("en.known")),
    byName(`KNOWN openair Festival ${run} 2031`),
    byAlias(`Known Open Air ${run}`),
    byName(`Original ${run}`),
    byName(`Former ${run}`),
  ])
    assert.deepEqual(find(candidate), { state: "known", slug }, JSON.stringify(candidate));
  assert.deepEqual(find({ ...byName(`Unrelated ${run}`), aliases: [`Strange ${run}`] }), {
    state: "new",
  });
});

test("a submission without an edition is waiting or rejected, whatever the year", async () => {
  const approved = [
    { action: "APPROVED", detail: { source: "festival-onboarding" } },
    staged("Shortname"),
  ];
  const pending = await submit("Pending", "PENDING");
  const unlinked = await submit("Unlinked", "APPROVED", approved);
  const rejected = await submit("Rejected", "REJECTED");
  await submit("Repeated", "REJECTED");
  const repeated = await submit("Repeated", "PENDING");
  const { find } = await readKnownFestivals(db);
  for (const [label, state, reference] of [
    ["Pending", "waiting", pending],
    ["Unlinked", "waiting", unlinked],
    ["Rejected", "rejected", rejected],
    ["Repeated", "waiting", repeated],
  ])
    for (const candidate of [
      byName(`${label} ${run}`),
      byName(`${label} Festival ${run} 2031`),
      byAlias(`${label} ${run}`),
      byAddress(`${site(label.toLowerCase())}2031/`),
    ])
      assert.deepEqual(find(candidate), { state, reference }, JSON.stringify(candidate));
  assert.deepEqual(find(byName(`Shortname ${run}`)), { state: "waiting", reference: unlinked });
});

test("a submission of the public form counts by its domain, not by its name", async () => {
  const visitor = await submit("Visitor", "REJECTED", [fromForm]);
  const unknown = await submit("Unlabelled", "REJECTED", []);
  const { find } = await readKnownFestivals(db);
  for (const [label, reference] of [
    ["Visitor", visitor],
    ["Unlabelled", unknown],
  ]) {
    const address = byAddress(site(label.toLowerCase()));
    assert.deepEqual(find(address), { state: "rejected", reference });
    assert.deepEqual(find(byName(`${label} ${run}`)), { state: "new" });
  }
});

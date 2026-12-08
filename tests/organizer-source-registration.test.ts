import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { ROCK_WERCHTER_TERMS } from "../lib/ingestion/adapters/edition-organizer.ts";
import {
  organizerRegistrationInput,
  organizerRegistrationIdentity,
  registerOrganizerGuidance,
} from "../lib/sources/register-organizer-guidance.ts";

const input = {
  kind: "camping" as const,
  festivalSlug: "alcatraz",
  editionId: "fixture-edition",
  editionYear: 2027,
  sourceUrl: "https://alcatraz.be/en/camping",
  commit: "a".repeat(40),
};
test("registration permits only adapter-owned exact organizer URLs and identity", () => {
  const identity = organizerRegistrationIdentity(input);
  assert.ok("city" in identity);
  assert.equal(identity.city, "Kortrijk");
  assert.equal(
    organizerRegistrationIdentity({
      ...input,
      kind: "overview",
      sourceUrl: "https://alcatraz.be/en/stages",
    }).organizerHost,
    "alcatraz.be",
  );
  for (const sourceUrl of [
    "https://foreign.example/camping",
    "https://alcatraz.be/en/camping?override=true",
    "https://user@alcatraz.be/en/camping",
  ])
    assert.throws(() => organizerRegistrationIdentity({ ...input, sourceUrl }), /Unregistered/);
  assert.throws(
    () => organizerRegistrationIdentity({ ...input, festivalSlug: "unknown" }),
    /Unregistered/,
  );
});
test("admission registration is restricted to the exact Pol'and'Rock newsroom", () => {
  const admission = {
    ...input,
    kind: "admission" as const,
    festivalSlug: "polandrock",
    sourceUrl: "https://newsroom.polandrockfestival.pl/",
  };
  assert.equal(organizerRegistrationIdentity(admission).organizerHost, "polandrockfestival.pl");
  for (const change of [
    { festivalSlug: "alcatraz" },
    { sourceUrl: "https://polandrockfestival.pl/" },
    { sourceUrl: admission.sourceUrl + "?page=2" },
    { sourceUrl: admission.sourceUrl + "archive" },
    { kind: "overview" } as const,
  ]) {
    assert.throws(() => organizerRegistrationIdentity({ ...admission, ...change }), /Unregistered/);
  }
});

test("strict input rejects caller facts and invalid apply fingerprints before any DB access", async () => {
  assert.throws(() => organizerRegistrationInput.parse({ ...input, facts: [] }));
  assert.throws(() => organizerRegistrationInput.parse({ ...input, editionYear: 1900 }));
  await assert.rejects(registerOrganizerGuidance(null!, input, "not-a-fingerprint"), /fingerprint/);
});

test("CLI redacts credential-bearing client initialization errors", () => {
  const secret = "synthetic-registration-secret";
  const result = spawnSync(process.execPath, ["scripts/register-organizer-guidance.mjs"], {
    encoding: "utf8",
    env: { ...process.env, DEPLOYED_COMMIT: "a".repeat(40), DATABASE_URL: `invalid://${secret}` },
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /^Organizer source registration failed;/);
  assert.ok(!result.stderr.includes(secret));
  assert.ok(!result.stderr.includes("Prisma"));
});

test("rail registration accepts only the adapter's Graspop organizer page, not the operator URL", () => {
  const rail = {
    ...input,
    kind: "rail-shuttle" as const,
    festivalSlug: "graspop",
    sourceUrl: "https://www.graspop.be/en/info/shuttles",
  };
  assert.deepEqual(organizerRegistrationIdentity(organizerRegistrationInput.parse(rail)), {
    countryCode: "BE",
    organizerHost: "graspop.be",
    url: rail.sourceUrl,
  });
  for (const change of [
    { festivalSlug: "alcatraz" },
    { sourceUrl: "https://www.graspop.be/en/info/festival-essentials" },
    { sourceUrl: "https://www.event-shuttle.be/en/GMM_Airport-rail-shuttle-c89443cc" },
    { sourceUrl: rail.sourceUrl + "?edition=2027" },
  ])
    assert.throws(() => organizerRegistrationIdentity({ ...rail, ...change }), /Unregistered/);
});

test("organizer terms registration requires the adapter's exact URL for the festival", () => {
  const terms = {
    ...input,
    kind: "organizer-terms" as const,
    festivalSlug: "rock-werchter",
    sourceUrl: ROCK_WERCHTER_TERMS,
  };
  assert.deepEqual(organizerRegistrationIdentity(organizerRegistrationInput.parse(terms)), {
    organizerHost: "rockwerchter.be",
    url: ROCK_WERCHTER_TERMS,
  });
  for (const change of [
    { festivalSlug: "rock-am-ring" },
    { sourceUrl: "https://www.rockwerchter.be/en/" },
    { sourceUrl: "https://rockwerchter.be/en/conditions-of-sale" },
    { sourceUrl: ROCK_WERCHTER_TERMS + "/" },
    { sourceUrl: ROCK_WERCHTER_TERMS + "?year=2027" },
    { sourceUrl: "https://rockwerchter.be.foreign.test/en/conditions-of-sale" },
  ]) {
    assert.throws(() => organizerRegistrationIdentity({ ...terms, ...change }), /Unregistered/);
  }
});

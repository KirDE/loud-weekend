import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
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
  assert.equal(organizerRegistrationIdentity(input).city, "Kortrijk");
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

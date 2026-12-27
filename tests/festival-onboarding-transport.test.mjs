import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { relayOnboardingRequest } from "../scripts/festival-onboarding-relay.ts";

const request = { operation: "onboardFestival", editionYear: 2027 };

test("the onboarding key starts one operation and labels it in the audit", () => {
  const calls = [];
  const answer =
    (body, status = 0) =>
    (program, args, options) => {
      calls.push({ program, args: args.slice(1), input: JSON.parse(options.input) });
      return { status, stdout: JSON.stringify(body) };
    };
  const completed = { status: "completed", visibility: "hidden" };
  assert.deepEqual(relayOnboardingRequest(request, answer(completed)), completed);
  assert.deepEqual(calls, [
    {
      program: process.execPath,
      args: ["POST", "/api/admin/importer-recipes/"],
      input: { ...request, access: "festival-onboarding" },
    },
  ]);
  const refused = { status: "refused", reason: "duplicateFestival", detail: "known-festival" };
  assert.deepEqual(relayOnboardingRequest(request, answer(refused, 3)), refused);
  for (const [reason, detail] of [
    ["invalidRequest", "Invalid recipe request."],
    ["invalidRequest", "Recipe request is too large."],
    // The operation may have stored a step before one of these.
    ["operationFailed", "Recipe operation failed."],
    ["operationFailed", "Recipe state does not match this request."],
  ])
    assert.deepEqual(relayOnboardingRequest(request, answer({ error: detail }, 3)), {
      status: "refused",
      reason,
      detail,
    });

  calls.length = 0;
  for (const other of [
    { operation: "select", sourceId: "source" },
    { operation: "registerSource" },
    { ...request, access: "administrator" },
    null,
  ])
    assert.throws(() => relayOnboardingRequest(other, answer(completed)), /Invalid onboarding/);
  assert.deepEqual(calls, [], "no other operation reaches the administrator");
  assert.throws(() => relayOnboardingRequest(request, answer(refused)), /Unexpected onboarding/);
  assert.throws(() => relayOnboardingRequest(request, answer(completed, 1)), /unavailable/);
});

test("the launcher accepts only the onboarding command and account", async () => {
  const launcher = await readFile("scripts/deploy/festival-onboarding-ssh", "utf8");
  assert.match(launcher, /\$\{SSH_ORIGINAL_COMMAND:-\} = festival-onboarding \]\]/);
  assert.match(launcher, /\$\{SUDO_USER:-\} = festival-radar-onboarding \]\]/);
  assert.match(launcher, /--property=User=www-data .*NoNewPrivileges=yes/);
  assert.match(launcher, /scripts\/festival-onboarding-relay\.ts"\n$/);
});

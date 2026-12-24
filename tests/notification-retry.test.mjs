import assert from "node:assert/strict";
import test from "node:test";
import { ProviderError, retryPlan } from "../lib/notification-retry.ts";

const now = Date.parse("2027-01-15T12:00:00Z");
const plan = (status, attempts, retryAfter) =>
  retryPlan(
    new ProviderError(
      "fixture",
      status &&
        new Response(null, { status, headers: retryAfter ? { "retry-after": retryAfter } : {} }),
    ),
    attempts,
    now,
  );
const minutes = (date) => (date.getTime() - now) / 60_000;

test("outage retries end about a day after the first attempt", () => {
  for (const status of [undefined, 408, 425, 429, 500, 503]) {
    let attempts = 1;
    let waited = 0;
    for (; !plan(status, attempts).exhausted; attempts++)
      waited += minutes(plan(status, attempts).nextAttemptAt);
    assert.ok(waited >= 24 * 60 && waited < 25 * 60, `${status}: ${waited} minutes`);
  }
});

test("Retry-After accepts seconds or a date, never shortens the backoff and is limited to a day", () => {
  for (const [header, expected] of [
    [undefined, 2],
    ["7200", 120],
    ["Fri, 15 Jan 2027 14:00:00 GMT", 120],
    ["Fri, 15 Jan 2027 10:00:00 GMT", 2],
    ["1", 2],
    ["-7200", 2],
    ["soon", 2],
    ["999999999999", 24 * 60],
  ])
    assert.equal(minutes(plan(503, 1, header).nextAttemptAt), expected, header);
});

test("only a provider that asks to slow down pauses its whole channel", () => {
  for (const [status, header, seconds] of [
    [429, undefined, 10],
    [429, "0", 10],
    [429, "0.2", 1],
    [429, "3", 3],
    [503, "7200", 7200],
  ])
    assert.equal(minutes(plan(status, 1, header).pauseUntil) * 60, seconds, `${status} ${header}`);
  for (const answer of [plan(undefined, 1), plan(503, 1), plan(400, 1, "7200")])
    assert.equal(answer.pauseUntil, undefined);
});

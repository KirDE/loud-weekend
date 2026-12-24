import assert from "node:assert/strict";

/** Fail when one synchronous call needs 5 s. CPU time keeps the bound independent of other work on the machine. */
export function withinCpuBudget<Result>(run: () => Result) {
  const start = process.cpuUsage();
  const result = run();
  const { user, system } = process.cpuUsage(start);
  assert((user + system) / 1e6 < 5, `took ${(user + system) / 1e6} s of CPU time`);
  return result;
}

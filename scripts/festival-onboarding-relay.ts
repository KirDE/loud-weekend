import type { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PROGRAM_RELAY_MS } from "../lib/ingestion/program-budgets.ts";
import { readReviewEnvelope, runReviewProcess } from "./recipe-review-io.mjs";

// The recipe route accepts the same amount. A program and its verifier fit.
const requestLimit = 5 * 1024 * 1024;
const responseLimit = 64 * 1024;
// The route answers with these errors before it starts the operation. Any other error can follow a stored step.
const invalidRequest = ["Invalid recipe request.", "Recipe request is too large."];

/** The onboarding key may start this one operation. The route validates the rest of the request. */
export function relayOnboardingRequest(
  request: Record<string, unknown> | null,
  launch?: typeof spawnSync,
) {
  if (request?.operation !== "onboardFestival" || "access" in request)
    throw new Error("Invalid onboarding request");
  const operator = fileURLToPath(new URL("./admin-operator.mjs", import.meta.url));
  const { status, body } = runReviewProcess(
    process.execPath,
    [operator, "POST", "/api/admin/importer-recipes/"],
    { ...request, access: "festival-onboarding" },
    launch,
    3,
    responseLimit,
    PROGRAM_RELAY_MS,
  );
  if (status !== 0 && typeof body?.error === "string")
    return {
      status: "refused",
      reason: invalidRequest.includes(body.error) ? "invalidRequest" : "operationFailed",
      detail: body.detail ?? body.error,
    };
  if (!(status === 0 ? ["completed", "unchanged"] : ["refused"]).includes(body?.status))
    throw new Error("Unexpected onboarding response");
  return body;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv.length !== 2) throw new Error("Unexpected onboarding relay arguments");
    const timer = setTimeout(() => {
      process.stdin.destroy(new Error("Onboarding input timed out"));
    }, 5_000);
    const request = await readReviewEnvelope(process.stdin, requestLimit).finally(() =>
      clearTimeout(timer),
    );
    console.log(JSON.stringify(relayOnboardingRequest(request)));
  } catch {
    console.error("Onboarding request rejected or temporarily unavailable");
    process.exitCode = 1;
  }
}

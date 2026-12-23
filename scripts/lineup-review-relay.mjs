import { repairResponseJson } from "../lib/ingestion/program-repair-wire.ts";
import { REPAIR_RELAY_MS, PROGRAM_RELAY_MS } from "../lib/ingestion/program-budgets.ts";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { executeDateRequest, validDateRequest } from "./date-review-command.mjs";
import { executeLineupRequest } from "./lineup-review-command.mjs";
import {
  executeProgramRepair,
  programRepairRequestLimit,
  validProgramRepairRequest,
} from "./program-repair-command.mjs";
import {
  executeProgramRevision,
  validProgramRevisionRequest,
} from "./program-revision-command.mjs";
import { readReviewEnvelope } from "./recipe-review-io.mjs";

export function relayLineupRequest(request, launch) {
  const args = [
    fileURLToPath(new URL("./admin-operator.mjs", import.meta.url)),
    "POST",
    "/api/admin/importer-recipes/",
  ];
  if (validProgramRepairRequest(request))
    return executeProgramRepair(process.execPath, args, request, launch, 3, REPAIR_RELAY_MS);
  if (validProgramRevisionRequest(request))
    return executeProgramRevision(process.execPath, args, request, launch, 3, REPAIR_RELAY_MS);
  const execute = validDateRequest(request) ? executeDateRequest : executeLineupRequest;
  return execute(process.execPath, args, request, launch, 3, PROGRAM_RELAY_MS);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv.length !== 2) throw new Error("Unexpected lineup relay arguments");
    const timer = setTimeout(() => {
      process.stdin.destroy(new Error("Lineup review input timed out"));
    }, 5_000);
    const request = await readReviewEnvelope(process.stdin, programRepairRequestLimit).finally(() =>
      clearTimeout(timer),
    );
    const response = relayLineupRequest(request);
    console.log(
      validProgramRepairRequest(request) || validProgramRevisionRequest(request)
        ? repairResponseJson(response)
        : JSON.stringify(response),
    );
  } catch {
    console.error("Lineup review request rejected or temporarily unavailable");
    process.exitCode = 1;
  }
}

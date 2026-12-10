#!/usr/bin/node
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  approveOperation,
  executeLineupRequest,
  inspectOperation,
  sshCommand,
  validLineupRequest,
} from "./lineup-review-command.mjs";
import {
  readRepairReplacement,
  removeRepairOriginals,
  saveRepairCase,
} from "./program-repair-cases.mjs";
import {
  applyProgramRepair,
  executeProgramRepair,
  inspectProgramRepair,
} from "./program-repair-command.mjs";
import {
  readReviewClientConfig,
  reviewSshArgs,
  validReviewClientConfig,
} from "./recipe-review-io.mjs";

const configPath = "/etc/loud-weekend/lineup-review.json";
const account = "festival-radar-lineup";

export function runLineupClient(args, config, launch) {
  const [action, eventId, sourceId, attemptId, candidateId, proofSha256] = args;
  const event = {
    kind: "recipe",
    profile: "lineup",
    notice: "review",
    eventId,
    sourceId,
    attemptId,
    candidateId,
  };
  const request =
    action === "approve"
      ? { operation: approveOperation, event, proofSha256 }
      : { operation: inspectOperation, event };
  if (
    (action !== "inspect" && action !== "approve") ||
    args.length !== (action === "inspect" ? 5 : 6) ||
    !validLineupRequest(request)
  )
    throw new Error("Invalid lineup review command");
  if (!validReviewClientConfig(config, account))
    throw new Error("Invalid lineup review configuration");
  return executeLineupRequest("/usr/bin/ssh", reviewSshArgs(config, sshCommand), request, launch);
}

export async function runProgramRepairClient(args, config, launch, root) {
  const [action, eventId, sourceId, attemptId, failureAuditId, caseId] = args;
  const inspection = action === "repair-inspect" && args.length === 5;
  const submission = action === "repair-apply" && args.length === 6;
  if ((!inspection && !submission) || !validReviewClientConfig(config, account))
    throw new Error("Invalid program repair command");
  const event = {
    kind: "recipe",
    profile: "program-repair",
    notice: "parser_error",
    eventId,
    sourceId,
    attemptId,
    failureAuditId,
  };
  const request = inspection
    ? { operation: inspectProgramRepair, event }
    : {
        operation: applyProgramRepair,
        event,
        caseId,
        source: await readRepairReplacement(eventId, root),
      };
  const result = executeProgramRepair(
    "/usr/bin/ssh",
    reviewSshArgs(config, sshCommand),
    request,
    launch,
  );
  if (result.status === "ready") return saveRepairCase(result, root);
  if (result.status === "applied")
    await removeRepairOriginals(eventId, root).catch(() => undefined);
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const repair = args[0] === "repair-inspect" || args[0] === "repair-apply";
  let config;
  try {
    config = await readReviewClientConfig(configPath, account);
  } catch {
    const reason = repair ? "programRepairToolNotConfigured" : "lineupToolNotConfigured";
    console.log(JSON.stringify({ status: "blocked", reason }));
    process.exitCode = 1;
  }
  if (config) {
    try {
      const result = repair
        ? await runProgramRepairClient(args, config)
        : runLineupClient(args, config);
      console.log(JSON.stringify(result));
    } catch {
      const reason = repair ? "programRepairToolUnavailable" : "lineupToolUnavailable";
      console.log(JSON.stringify({ status: "blocked", reason }));
      process.exitCode = 1;
    }
  }
}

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

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let config;
  try {
    config = await readReviewClientConfig(configPath, account);
  } catch {
    console.log(JSON.stringify({ status: "blocked", reason: "lineupToolNotConfigured" }));
    process.exitCode = 1;
  }
  if (config) {
    try {
      console.log(JSON.stringify(runLineupClient(process.argv.slice(2), config)));
    } catch {
      console.log(JSON.stringify({ status: "blocked", reason: "lineupToolUnavailable" }));
      process.exitCode = 1;
    }
  }
}

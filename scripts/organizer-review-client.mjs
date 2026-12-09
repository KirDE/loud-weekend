#!/usr/bin/node
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  approveOperation,
  executeOrganizerRequest,
  inspectOperation,
  sshCommand,
  validOrganizerIntent,
  validOrganizerRequest,
  validOrganizerSeal,
} from "./organizer-review-command.mjs";
import {
  readReviewClientConfig,
  reviewSshArgs,
  validReviewClientConfig,
} from "./recipe-review-io.mjs";

const configPath = "/etc/loud-weekend/organizer-review.json";
const account = "festival-radar-organizer";

export function validOrganizerClientConfig(config) {
  return validReviewClientConfig(config, account);
}

export function runOrganizerClient(args, config, launch) {
  const [action, eventId, sourceId, attemptId, candidateId, captureId, manifestSha256] = args;
  const event = { kind: "recipe", notice: "review", eventId, sourceId, attemptId, candidateId };
  const request = { operation: inspectOperation, event };
  if (
    !validOrganizerRequest(request) ||
    (action !== "inspect" && action !== "approve") ||
    args.length !== (action === "inspect" ? 5 : 7) ||
    (action === "approve" && !validOrganizerSeal({ captureId, manifestSha256 }))
  ) {
    throw new Error("Invalid organizer review command");
  }
  if (!validOrganizerClientConfig(config))
    throw new Error("Invalid organizer review configuration");

  const sshArgs = reviewSshArgs(config, sshCommand);
  const send = (body) => executeOrganizerRequest("/usr/bin/ssh", sshArgs, body, launch);
  const review = send(request);
  if (action === "inspect" || review.status === "blocked") return review;

  // Verified capture identities bind the name. Page text never goes into shell arguments.
  const { intent } = review;
  if (
    !validOrganizerIntent(intent) ||
    intent.captureId !== captureId ||
    intent.manifestSha256 !== manifestSha256
  ) {
    return { status: "blocked", reason: "sealedIntentChanged" };
  }
  return send({ operation: approveOperation, event, intent });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let config;
  try {
    config = await readReviewClientConfig(configPath, account);
  } catch {
    console.log(JSON.stringify({ status: "blocked", reason: "organizerToolNotConfigured" }));
    process.exitCode = 1;
  }
  if (config) {
    try {
      console.log(JSON.stringify(runOrganizerClient(process.argv.slice(2), config)));
    } catch {
      console.log(JSON.stringify({ status: "blocked", reason: "organizerToolUnavailable" }));
      process.exitCode = 1;
    }
  }
}

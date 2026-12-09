#!/usr/bin/node
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  admissionTerminalMessage,
  approveOperation,
  executeAdmissionRequest,
  holdOperation,
  inspectOperation,
  sshCommand,
  validAdmissionRequest,
} from "./admission-review-command.mjs";
import {
  readReviewClientConfig,
  reviewSshArgs,
  validReviewClientConfig,
} from "./recipe-review-io.mjs";

const configPath = "/etc/loud-weekend/admission-review.json";
const account = "festival-radar-admission";

export function runAdmissionClient(args, config, launch) {
  const [
    action,
    eventId,
    sourceId,
    editionId,
    attemptId,
    candidateId,
    captureId,
    generation,
    manifestSha256,
    proof,
  ] = args;
  const event = {
    kind: "recipe",
    profile: "admission",
    notice: "review",
    eventId,
    sourceId,
    editionId,
    attemptId,
    candidateId,
    captureId,
    generation: /^[1-9][0-9]*$/.test(generation) ? Number(generation) : 0,
    manifestSha256,
  };
  const request =
    action === "inspect"
      ? { operation: inspectOperation, event }
      : {
          operation: action === "hold" ? holdOperation : approveOperation,
          event,
          decisionSha256: proof,
        };
  if (
    !["inspect", "approve", "hold"].includes(action) ||
    args.length !== (action === "inspect" ? 9 : 10) ||
    !validAdmissionRequest(request) ||
    !validReviewClientConfig(config, account)
  )
    throw new Error("Invalid admission review command");
  const result = executeAdmissionRequest(
    "/usr/bin/ssh",
    reviewSshArgs(config, sshCommand),
    request,
    launch,
  );
  const terminalMessage = admissionTerminalMessage(event, result);
  return { ...result, ...(terminalMessage && { terminalMessage }) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const config = await readReviewClientConfig(configPath, account);
    console.log(JSON.stringify(runAdmissionClient(process.argv.slice(2), config)));
  } catch {
    console.log(JSON.stringify({ status: "blocked", reason: "admissionToolUnavailable" }));
    process.exitCode = 1;
  }
}

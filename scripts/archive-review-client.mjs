#!/usr/bin/node
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  archiveReplyDisposition,
  executeArchiveRequest,
  holdOperation,
  inspectOperation,
  sshCommand,
  validArchiveRequest,
} from "./archive-review-command.mjs";
import {
  readReviewClientConfig,
  reviewSshArgs,
  validReviewClientConfig,
} from "./recipe-review-io.mjs";

const configPath = "/etc/loud-weekend/archive-review.json";
const account = "festival-radar-archive";

export function runArchiveClient(args, config, launch) {
  const [action, eventId, sourceId, proofSha256] = args;
  const event = { eventId, sourceId };
  const request =
    action === "inspect"
      ? { operation: inspectOperation, case: event }
      : { operation: holdOperation, case: event, proofSha256 };
  if (
    !["inspect", "hold"].includes(action) ||
    args.length !== (action === "inspect" ? 3 : 4) ||
    !validArchiveRequest(request) ||
    !validReviewClientConfig(config, account)
  )
    throw new Error("Invalid archive review command");
  const result = executeArchiveRequest(
    "/usr/bin/ssh",
    reviewSshArgs(config, sshCommand),
    request,
    launch,
  );
  return { ...result, ...archiveReplyDisposition(event, request.operation, result) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const config = await readReviewClientConfig(configPath, account);
    console.log(JSON.stringify(runArchiveClient(process.argv.slice(2), config)));
  } catch {
    console.log(JSON.stringify({ status: "blocked", reason: "archiveToolUnavailable" }));
    process.exitCode = 1;
  }
}

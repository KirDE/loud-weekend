#!/usr/bin/node
import { lstat, readFile } from "node:fs/promises";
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

const configPath = "/etc/loud-weekend/organizer-review.json";
const absoluteFilename = (value) =>
  typeof value === "string" &&
  /^(\/[A-Za-z0-9._-]+)+$/.test(value) &&
  value.split("/").every((part) => part !== "." && part !== "..");

export function validOrganizerClientConfig(config) {
  return (
    config &&
    typeof config === "object" &&
    Object.keys(config).sort().join() === "identityFile,knownHostsFile,target" &&
    typeof config.target === "string" &&
    /^festival-radar-organizer@[A-Za-z0-9][A-Za-z0-9.-]*$/.test(config.target) &&
    absoluteFilename(config.identityFile) &&
    absoluteFilename(config.knownHostsFile) &&
    config.identityFile !== config.knownHostsFile
  );
}

async function trustedFile(filename, uid, forbiddenMode) {
  const file = await lstat(filename);
  if (!file.isFile() || file.uid !== uid || file.mode & forbiddenMode) {
    throw new Error("Untrusted organizer review configuration");
  }
}

async function readConfig() {
  await trustedFile(configPath, 0, 0o027);
  const config = JSON.parse(await readFile(configPath, "utf8"));
  if (!validOrganizerClientConfig(config))
    throw new Error("Invalid organizer review configuration");
  await trustedFile(config.identityFile, process.getuid(), 0o077);
  await trustedFile(config.knownHostsFile, 0, 0o022);
  return config;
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

  const sshArgs = [
    "-F",
    "/dev/null",
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=5",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "GlobalKnownHostsFile=/dev/null",
    "-o",
    "UserKnownHostsFile=" + config.knownHostsFile,
    "-o",
    "IdentityAgent=none",
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "ClearAllForwardings=yes",
    "-i",
    config.identityFile,
    config.target,
    sshCommand,
  ];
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
    config = await readConfig();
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

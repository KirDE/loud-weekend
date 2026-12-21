import { spawnSync } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";

const absoluteFilename = (value) =>
  typeof value === "string" &&
  /^(\/[A-Za-z0-9._-]+)+$/.test(value) &&
  value.split("/").every((part) => part !== "." && part !== "..");

export function validReviewClientConfig(config, account) {
  return (
    config &&
    typeof config === "object" &&
    Object.keys(config).sort().join() === "identityFile,knownHostsFile,target" &&
    typeof config.target === "string" &&
    config.target.startsWith(`${account}@`) &&
    /^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(config.target.slice(account.length + 1)) &&
    absoluteFilename(config.identityFile) &&
    absoluteFilename(config.knownHostsFile) &&
    config.identityFile !== config.knownHostsFile
  );
}

async function trustedFile(filename, uid, forbiddenMode) {
  const file = await lstat(filename);
  if (!file.isFile() || file.uid !== uid || file.mode & forbiddenMode)
    throw new Error("Untrusted recipe review configuration");
}

export async function readReviewClientConfig(configPath, account) {
  await trustedFile(configPath, 0, 0o027);
  const config = JSON.parse(await readFile(configPath, "utf8"));
  if (!validReviewClientConfig(config, account))
    throw new Error("Invalid recipe review configuration");
  await trustedFile(config.identityFile, process.getuid(), 0o077);
  await trustedFile(config.knownHostsFile, 0, 0o022);
  return config;
}

export function reviewSshArgs(config, command) {
  return [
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
    command,
  ];
}

export async function readReviewText(source, limit) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of source) {
    bytes += chunk.length;
    if (bytes > limit) throw new Error("Recipe review request too large");
    chunks.push(chunk);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}

export async function readReviewEnvelope(source, limit = 2048) {
  return JSON.parse(await readReviewText(source, limit));
}

export function runReviewProcess(
  command,
  args,
  request,
  launch = spawnSync,
  blockedExit = 0,
  maxBuffer = 16_384,
  timeout = 55_000,
) {
  const { status, stdout, error } = launch(command, args, {
    input: JSON.stringify(request),
    encoding: "utf8",
    stdio: ["pipe", "pipe", "ignore"],
    timeout,
    killSignal: "SIGKILL",
    maxBuffer,
  });
  if (error || (status !== 0 && status !== blockedExit))
    throw new Error("Recipe review service unavailable");
  return { status, body: JSON.parse(stdout) };
}

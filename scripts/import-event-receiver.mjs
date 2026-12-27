import { access, lstat, mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import path from "node:path";
import {
  importReceiverVersion,
  lineupReviewClient,
  validDispatchEvent,
} from "../lib/ingestion/import-event-transport.mjs";
const execute = promisify(execFile);

async function reviewToolAvailable(client) {
  try {
    const executable = await lstat(client);
    if (!executable.isFile() || executable.uid !== 0 || executable.mode & 0o022) return false;
    await access(client, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const validInstructions = (text, { eventId }) =>
  typeof text === "string" && text.length <= 20_000 && text.includes(eventId);

export async function receiveEvent(event, config, deps = {}) {
  if (!validDispatchEvent(event)) throw new Error("Invalid event");
  if (event.kind === "probe") return { eventId: event.eventId, status: "accepted" };
  await mkdir(config.stateDir, { recursive: true, mode: 0o700 });
  const receipt = path.join(config.stateDir, event.eventId + ".json");
  try {
    const existing = JSON.parse(await readFile(receipt, "utf8"));
    if (existing.status === "accepted") return { eventId: event.eventId, status: "accepted" };
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  // Re-check the committed application state BEFORE invoking any model.
  const credentials = JSON.parse(await readFile(config.apiConfig, "utf8"));
  const lineupTool =
    event.profile === "lineup" &&
    event.notice === "review" &&
    config.lineupReviewTool === true &&
    (await (deps.lineupToolAvailable ?? (() => reviewToolAvailable(lineupReviewClient)))());
  const url = new URL("/api/ingestion/agent/", credentials.baseUrl);
  url.searchParams.set("mode", "event");
  url.searchParams.set("event", JSON.stringify(event));
  url.searchParams.set("receiver", String(importReceiverVersion));
  url.searchParams.set("runbook", config.runbook);
  if (lineupTool) url.searchParams.set("lineupTool", "true");
  const response = await (deps.fetch ?? fetch)(url, {
    headers: { authorization: "Bearer " + credentials.token },
    redirect: "error",
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error("Event lookup unavailable");
  const verified = await response.json();
  let gatewayRunId;
  if (verified.ready !== true) {
    if (verified.obsolete !== true) throw new Error("Event temporarily unavailable");
    // Obsolete events are acknowledged without spending model tokens.
    // A newer attempt may still need the same semantic failure episode ID.
    return { eventId: event.eventId, status: "obsolete" };
  } else {
    // The live release writes the instructions. A release without them gets the event again later.
    if (!validInstructions(verified.instructions, event))
      throw new Error("Event instructions unavailable");
    const programRepair = event.profile === "program-repair";
    const dateReview = event.profile === "dates";
    const candidateReview = event.profile === "candidate";
    if (
      programRepair &&
      (config.programRepairTool !== true ||
        !(await (deps.lineupToolAvailable ?? (() => reviewToolAvailable(lineupReviewClient)))()))
    )
      throw new Error("Program repair client temporarily unavailable");
    if (
      (dateReview || candidateReview) &&
      ((candidateReview ? config.candidateReviewTool : config.dateReviewTool) !== true ||
        !(await (deps.lineupToolAvailable ?? (() => reviewToolAvailable(lineupReviewClient)))()))
    )
      throw new Error("Date review client temporarily unavailable");
    const params = {
      agentId: config.agentId,
      sessionKey: config.sessionKey,
      message: verified.instructions,
      idempotencyKey: "festival-import-" + event.eventId,
      deliver: true,
      channel: "telegram",
      to: config.to,
      threadId: config.threadId,
      replyAccountId: config.accountId,
      timeout: 1800,
    };
    const result = await (
      deps.submit ??
      (async (p) => {
        const { stdout } = await execute(
          config.openclaw,
          [
            "gateway",
            "call",
            "agent",
            "--json",
            "--timeout",
            "12000",
            "--params",
            JSON.stringify(p),
          ],
          {
            timeout: 15000,
            maxBuffer: 65536,
            env: {
              ...process.env,
              PATH: "/home/openclaw/.npm-global/bin:/usr/local/bin:/usr/bin:/bin",
            },
          },
        );
        return JSON.parse(stdout);
      })
    )(params);
    if (
      !result ||
      !result.runId ||
      !["accepted", "ok", "queued", "in_flight"].includes(result.status)
    )
      throw new Error("Event admission not confirmed");
    if (programRepair || dateReview || candidateReview) {
      if (typeof result.runId !== "string" || !/^[A-Za-z0-9_.:-]{1,160}$/.test(result.runId))
        throw new Error("Invalid review run identifier");
      gatewayRunId = result.runId;
    }
  }
  const tmp = `${receipt}.${randomUUID()}.tmp`;
  const file = await open(tmp, "wx", 0o600);
  try {
    try {
      await file.writeFile(
        JSON.stringify({
          status: "accepted",
          at: new Date().toISOString(),
          ...(gatewayRunId && { gatewayRunId }),
        }),
      );
    } finally {
      await file.close();
    }
    await rename(tmp, receipt);
  } catch (error) {
    await rm(tmp, { force: true });
    // A concurrent replacement can deny rename on some filesystems. It counts only
    // if the sibling has already committed the same accepted receipt.
    if (!["EACCES", "EEXIST", "EPERM"].includes(error.code)) throw error;
    const existing = await readFile(receipt, "utf8")
      .then(JSON.parse)
      .catch(() => null);
    if (existing?.status !== "accepted" || (gatewayRunId && existing.gatewayRunId !== gatewayRunId))
      throw error;
  }
  return { eventId: event.eventId, status: "accepted" };
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    if (process.env.SSH_ORIGINAL_COMMAND !== "festival-import-event")
      throw new Error("Restricted event command required");
    if (process.argv.length !== 3 || (await stat(process.argv[2])).mode & 0o077)
      throw new Error("Private receiver configuration required");
    const config = JSON.parse(await readFile(process.argv[2], "utf8"));
    let body = "";
    const timer = setTimeout(() => process.exit(2), 5000);
    for await (const chunk of process.stdin) {
      body += chunk;
      if (Buffer.byteLength(body) > 2048) throw new Error("Event too large");
    }
    clearTimeout(timer);
    console.log(JSON.stringify(await receiveEvent(JSON.parse(body), config)));
  } catch {
    console.error("Import event rejected or temporarily unavailable");
    process.exitCode = 1;
  }
}

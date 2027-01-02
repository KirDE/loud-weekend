import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/** @import { RecipeDispatchEvent } from "./recipes/import-event.ts" */
/** @import { FestivalRequestEvent } from "../festival-requests/dispatch.ts" */

/** Raise this when the receiver on the agent's host must be replaced. The health check then reports an older one. */
export const importReceiverVersion = 3;
/** The review client on the agent's host. */
export const lineupReviewClient =
  "/usr/local/libexec/loud-weekend-lineup/scripts/lineup-review-client.mjs";

const id = /^[a-zA-Z0-9_-]{1,160}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const digest = /^[a-f0-9]{64}$/;
/**
 * @param {unknown} value
 * @param {RegExp} pattern
 * @returns {value is string}
 */
const matches = (value, pattern) => typeof value === "string" && pattern.test(value);

export const candidateResponseLimit = 98_304;
/** Acts per billing group in a candidate, its signed roster decision and the approval receipt. */
export const candidateRosterLimit = 500;

/** @param {{ [field: string]: unknown } | null | undefined} item */
export function validRosterEvidence(item) {
  return (
    matches(item?.sourceUrl, /^https:\/\/[^\s]{1,2040}$/) &&
    matches(item.observedAt, /^\d{4}-\d{2}-\d{2}T[^\s]{1,32}$/) &&
    matches(item.contentHash, digest) &&
    matches(item.excerpt, /^[\P{Cc}\t\r\n]{1,2000}$/u) &&
    item.adapter === "recipe-program"
  );
}

/** @param {unknown} value */
export function validRosterCreditText(value) {
  return matches(value, /^[^\p{Cc}]{1,200}$/u);
}

/**
 * Effects the reviewer signs for a page-sequence roster decision.
 * @param {boolean} hasNewArtists
 * @returns {["appendRoster"] | ["appendRoster", "createUnresolvedArtists"]}
 */
export function pageRosterEffects(hasNewArtists) {
  return hasNewArtists ? ["appendRoster", "createUnresolvedArtists"] : ["appendRoster"];
}

/**
 * Leave room for the bounded intent, edition and source identity in the signed reply.
 * @param {{ startDate?: unknown; endDate?: unknown } | null | undefined} after
 * @param {unknown} changes
 * @param {unknown} evidence
 */
export function candidateDatePayloadFits(after, changes, evidence) {
  /** @param {unknown} text */
  const value = (text) => matches(text, /^[^\p{Cc}]{1,2048}$/u);
  return (
    !!after?.startDate &&
    !!after.endDate &&
    Array.isArray(changes) &&
    changes.length > 0 &&
    changes.length <= 310 &&
    changes.every(
      (change) =>
        (change?.before === undefined || value(change.before)) &&
        (change?.after === undefined || value(change.after)),
    ) &&
    Array.isArray(evidence) &&
    evidence.length > 0 &&
    evidence.length <= 80 &&
    evidence.every((item) => value(item?.excerpt)) &&
    Buffer.byteLength(JSON.stringify({ changes, evidence })) <= candidateResponseLimit - 4096
  );
}

/** @param {any} e Decoded JSON of unknown shape; every field is tested here. */
export function validDispatchEvent(e) {
  if (!e || typeof e !== "object" || !/^[a-f0-9]{64}$/.test(e.eventId)) return false;
  if (e.kind === "probe") return Object.keys(e).sort().join() === "eventId,kind";
  if (e.kind === "festivalRequest")
    return (
      Object.keys(e).sort().join() === "eventId,kind,reference,round,step" &&
      matches(e.reference, id) &&
      ["decide", "finish"].includes(e.step) &&
      Number.isSafeInteger(e.round) &&
      e.round > 0
    );
  if (e.kind === "recipe") {
    const keys = Object.keys(e).sort().join();
    if (e.profile === "program-repair") {
      return (
        keys === "attemptId,eventId,failureAuditId,kind,notice,profile,sourceId" &&
        e.notice === "parser_error" &&
        [e.sourceId, e.failureAuditId].every((value) => matches(value, id)) &&
        matches(e.attemptId, uuid) &&
        matches(e.eventId, digest)
      );
    }
    if (["dates", "candidate"].includes(e.profile)) {
      const base = "editionId,eventId,generation,kind,manifestSha256,notice,profile,sourceId";
      const ordinary = "attemptId,candidateId,captureId," + base;
      const warning = "attemptId,candidateId,captureId,decision," + base;
      return (
        (keys === ordinary ||
          (e.profile === "candidate" &&
            [
              "warningHold",
              "admissionWarningHold",
              "completeCandidateHold",
              "rosterAdditions",
              "pageRosterAdditions",
              "camping",
              "editionFacts",
            ].includes(e.decision) &&
            keys === warning)) &&
        e.notice === "review" &&
        [e.sourceId, e.editionId, e.candidateId].every((value) => matches(value, id)) &&
        [e.attemptId, e.captureId].every((value) => matches(value, uuid)) &&
        [e.eventId, e.manifestSha256].every((value) => matches(value, digest)) &&
        Number.isSafeInteger(e.generation) &&
        e.generation > 0
      );
    }
    if (!matches(e.eventId, digest) || !matches(e.sourceId, id) || !matches(e.attemptId, uuid))
      return false;
    if (e.profile === "lineup" && e.notice === "review")
      return (
        keys === "attemptId,candidateId,eventId,kind,notice,profile,sourceId" &&
        matches(e.candidateId, id)
      );
    return e.profile === "lineup"
      ? keys === "attemptId,eventId,kind,notice,profile,sourceId" &&
          e.notice === "recipeEditionDatesMismatch"
      : keys === "attemptId,eventId,kind,notice,sourceId" &&
          ["fetch_error", "parser_error"].includes(e.notice);
  }
  return false;
}

/**
 * @returns {env is NodeJS.ProcessEnv &
 *   Record<"IMPORT_EVENTS_SSH_TARGET" | "IMPORT_EVENTS_SSH_KEY_B64", string>}
 */
export function transportConfigured(env = process.env) {
  return Boolean(
    env.IMPORT_EVENTS_SSH_TARGET &&
    env.IMPORT_EVENTS_SSH_KEY_B64 &&
    (env.IMPORT_EVENTS_KNOWN_HOSTS_B64 || env.IMPORT_EVENTS_KNOWN_HOSTS),
  );
}
// New deployments use base64 to preserve all pin bytes across shell and Node env files.
// The legacy fallback supports existing raw/single-line escaped pins during rollout.
/** @param {string} [encoded] */
export function knownHostsText(value = "", encoded) {
  return (
    (encoded ? Buffer.from(encoded, "base64").toString("utf8") : value.replaceAll("\\ ", " ")) +
    "\n"
  );
}
/**
 * @param {RecipeDispatchEvent | FestivalRequestEvent} event
 * @returns {Promise<void | "obsolete">}
 */
export async function sendImportEvent(event, env = process.env) {
  if (
    !validDispatchEvent(event) ||
    !transportConfigured(env) ||
    !/^[a-z_][a-z0-9_-]*@[a-zA-Z0-9.-]+$/.test(env.IMPORT_EVENTS_SSH_TARGET)
  )
    throw new Error("Invalid import event transport");
  const dir = await mkdtemp(path.join(tmpdir(), "import-event-"));
  try {
    const key = path.join(dir, "key"),
      known = path.join(dir, "known_hosts");
    await writeFile(key, Buffer.from(env.IMPORT_EVENTS_SSH_KEY_B64, "base64"), { mode: 0o600 });
    await writeFile(
      known,
      knownHostsText(env.IMPORT_EVENTS_KNOWN_HOSTS, env.IMPORT_EVENTS_KNOWN_HOSTS_B64),
      { mode: 0o600 },
    );
    return await new Promise((resolve, reject) => {
      const child = spawn(
        "/usr/bin/ssh",
        [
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
          "IdentitiesOnly=yes",
          "-o",
          "ClearAllForwardings=yes",
          "-o",
          "UserKnownHostsFile=" + known,
          "-i",
          key,
          env.IMPORT_EVENTS_SSH_TARGET,
          "festival-import-event",
        ],
        { stdio: ["pipe", "pipe", "ignore"] },
      );
      let result = "",
        oversized = false;
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
      }, 25_000);
      child.stdout.on("data", (chunk) => {
        if (result.length + chunk.length > 4096) {
          oversized = true;
          child.kill("SIGKILL");
        } else result += chunk;
      });
      child.on("error", () => {
        clearTimeout(timer);
        reject(new Error("Import event transport unavailable"));
      });
      child.stdin.on("error", () => {});
      child.on("close", (code) => {
        clearTimeout(timer);
        try {
          const reply = JSON.parse(result);
          if (
            code !== 0 ||
            oversized ||
            reply.eventId !== event.eventId ||
            (reply.status !== "accepted" && reply.status !== "obsolete")
          )
            throw new Error();
          resolve(reply.status === "obsolete" ? "obsolete" : undefined);
        } catch {
          reject(new Error("Import event not acknowledged"));
        }
      });
      child.stdin.end(JSON.stringify(event));
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

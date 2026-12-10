import { createHash } from "node:crypto";
import { validDispatchEvent } from "../lib/ingestion/import-event-transport.mjs";
import { runReviewProcess } from "./recipe-review-io.mjs";

export const inspectProgramRepair = "inspectProgramRepairEvent";
export const applyProgramRepair = "applyProgramRepairEvent";
export const programRepairSourceLimit = 512 * 1024;
export const programRepairRequestLimit = 6 * programRepairSourceLimit + 4096;

const digest = /^[a-f0-9]{64}$/u;
const identifier = /^[a-zA-Z0-9_-]{1,160}$/u;
const matches = (value, pattern) => typeof value === "string" && pattern.test(value);
const hasKeys = (value, keys) => Object.keys(value).sort().join() === keys;
export const textSha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");

const validSource = (source) =>
  typeof source === "string" &&
  source.length > 0 &&
  source.isWellFormed() &&
  Buffer.byteLength(source, "utf8") <= programRepairSourceLimit;

export function validProgramRepairRequest(request) {
  const { event, operation, caseId, source } = request ?? {};
  if (event?.kind !== "recipe" || event.profile !== "program-repair" || !validDispatchEvent(event))
    return false;
  if (operation === inspectProgramRepair) return hasKeys(request, "event,operation");
  return (
    operation === applyProgramRepair &&
    hasKeys(request, "caseId,event,operation,source") &&
    matches(caseId, identifier) &&
    validSource(source)
  );
}

function artifact(item, limit) {
  const { sha256, text } = item ?? {};
  if (
    !matches(sha256, digest) ||
    typeof text !== "string" ||
    text.length === 0 ||
    !text.isWellFormed() ||
    Buffer.byteLength(text, "utf8") > limit ||
    textSha256(text) !== sha256
  )
    throw new Error("Invalid program repair artifact");
  return { sha256, text };
}

function repairInspection(body, event) {
  const {
    caseId,
    eventId,
    sourceUrl,
    editionYear,
    generation,
    revision,
    program,
    healthy,
    failed,
  } = body;
  if (
    eventId !== event.eventId ||
    !matches(caseId, identifier) ||
    !matches(sourceUrl, /^https:\/\/[^\s]{1,2048}$/u) ||
    ![editionYear, generation, revision].every((value) => Number.isSafeInteger(value) && value > 0)
  )
    throw new Error("Invalid program repair inspection");
  const keys = ["linkedText", "requiredHtml"];
  const pair = keys.filter((key) => healthy?.[key] !== undefined);
  if (pair.length > 1 || keys.some((key) => pair.includes(key) !== (failed?.[key] !== undefined)))
    throw new Error("Incomplete program repair pair");
  const [linkedKey] = pair;
  const linked = healthy?.[linkedKey];
  const capture = (item) => {
    if (!linkedKey) return artifact(item, programRepairSourceLimit);
    const { url, observedAt, role } = item[linkedKey] ?? {};
    const requiredHtml = linkedKey === "requiredHtml";
    const address = URL.parse(url ?? "");
    if (
      !matches(url, /^https:\/\/[^\s]{1,2048}$/u) ||
      address?.origin !== new URL(sourceUrl).origin ||
      address.username ||
      address.password ||
      address.search ||
      address.hash ||
      address.href !== url ||
      url !== linked.url ||
      (requiredHtml && (!matches(role, /^[a-z][a-z0-9_-]{0,63}$/u) || role !== linked.role)) ||
      !matches(observedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u)
    )
      throw new Error("Invalid linked program repair evidence");
    return {
      ...artifact(item, programRepairSourceLimit),
      [linkedKey]: {
        url,
        observedAt,
        ...(requiredHtml && { role }),
        ...artifact(
          item[linkedKey],
          requiredHtml ? 2 * programRepairSourceLimit : programRepairSourceLimit,
        ),
      },
    };
  };
  return {
    status: "ready",
    caseId,
    eventId,
    sourceUrl,
    editionYear,
    generation,
    revision,
    program: artifact(program, programRepairSourceLimit),
    healthy: capture(healthy),
    failed: capture(failed),
  };
}

export function executeProgramRepair(command, args, request, launch, blockedExit = 0) {
  if (!validProgramRepairRequest(request)) throw new Error("Invalid program repair request");
  const { status, body } = runReviewProcess(
    command,
    args,
    request,
    launch,
    blockedExit,
    10 * 1024 * 1024,
  );
  if (
    status === blockedExit &&
    body?.status === "blocked" &&
    matches(body.reason, /^[A-Za-z]{1,64}$/u)
  )
    return {
      status: "blocked",
      reason: body.reason,
      ...(body.noReply === true && { noReply: true }),
    };
  if (status !== 0) throw new Error("Unexpected program repair response");
  if (request.operation === inspectProgramRepair && body?.status === "ready")
    return repairInspection(body, request.event);
  if (
    body?.status === "applied" &&
    body.eventId === request.event.eventId &&
    matches(body.caseId, identifier) &&
    (request.operation !== applyProgramRepair || request.caseId === body.caseId) &&
    matches(body.auditId, identifier) &&
    matches(body.programSha256, digest) &&
    Number.isSafeInteger(body.revision) &&
    body.revision > 0 &&
    Number.isSafeInteger(body.generation) &&
    body.generation > 0 &&
    matches(body.terminalMessage, /^[^\p{Cc}]{1,500}$/u)
  )
    return {
      status: "applied",
      caseId: body.caseId,
      eventId: body.eventId,
      auditId: body.auditId,
      revision: body.revision,
      generation: body.generation,
      programSha256: body.programSha256,
      terminalMessage: body.terminalMessage,
      ...(request.operation === inspectProgramRepair && { noReply: true }),
    };
  throw new Error("Unexpected program repair response");
}

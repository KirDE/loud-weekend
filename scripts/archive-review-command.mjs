import { readReviewEnvelope, runReviewProcess } from "./recipe-review-io.mjs";

export const inspectOperation = "inspectArchiveEvent";
export const holdOperation = "holdArchiveEvent";
export const sshCommand = "festival-archive-review";

const digest = /^[a-f0-9]{64}$/;
const identifier = /^[a-zA-Z0-9_-]{1,160}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const reasonCode = /^[a-zA-Z]{1,64}$/;
const dateTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const matches = (value, pattern) => typeof value === "string" && pattern.test(value);
const keys = (value) => Object.keys(value).sort().join();

export function validArchiveRequest(request) {
  const { case: event, operation, proofSha256 } = request ?? {};
  if (
    !event ||
    keys(event) !== "eventId,sourceId" ||
    !matches(event.eventId, digest) ||
    !matches(event.sourceId, identifier)
  )
    return false;
  return operation === inspectOperation
    ? keys(request) === "case,operation"
    : operation === holdOperation &&
        keys(request) === "case,operation,proofSha256" &&
        matches(proofSha256, digest);
}

export async function readArchiveRequest(source) {
  const request = await readReviewEnvelope(source);
  if (!validArchiveRequest(request)) throw new Error("Invalid archive review request");
  return request;
}

function isBoundedProof(proof) {
  return (
    keys(proof) ===
      "attemptId,candidateId,captureId,documentSha256,editionId,editionYear,eventId,generation," +
        "manifestSha256,observedAt,proofSha256,reason,revision,sourceId,sourceUrl,status" &&
    [proof.editionId, proof.candidateId].every((value) => matches(value, identifier)) &&
    [proof.captureId, proof.attemptId].every((value) => matches(value, uuid)) &&
    [proof.proofSha256, proof.documentSha256, proof.manifestSha256].every((value) =>
      matches(value, digest),
    ) &&
    [proof.generation, proof.revision].every((value) => Number.isSafeInteger(value) && value > 0) &&
    Number.isInteger(proof.editionYear) &&
    proof.editionYear >= 2000 &&
    proof.editionYear <= 2100 &&
    matches(proof.sourceUrl, /^https:\/\/[^\s]{1,2040}$/) &&
    matches(proof.observedAt, dateTime) &&
    matches(proof.reason, reasonCode)
  );
}

export function executeArchiveRequest(command, args, request, launch, blockedExit = 0) {
  if (!validArchiveRequest(request)) throw new Error("Invalid archive review request");
  const { status, body } = runReviewProcess(command, args, request, launch, blockedExit);
  if (
    status === blockedExit &&
    body?.status === "blocked" &&
    keys(body) === "reason,status" &&
    matches(body.reason, reasonCode)
  )
    return body;
  if (
    status === 0 &&
    body?.sourceId === request.case.sourceId &&
    body.eventId === request.case.eventId
  ) {
    if (
      body.status === "held" &&
      keys(body) === "auditId,candidateId,eventId,reason,sourceId,status" &&
      matches(body.candidateId, identifier) &&
      matches(body.auditId, identifier) &&
      body.reason === "evidenceUncertain"
    )
      return body;
    if (request.operation === inspectOperation && body.status === "ready" && isBoundedProof(body))
      return body;
  }
  throw new Error("Invalid archive review response");
}

export function archiveReplyDisposition(event, operation, result) {
  if (result.status === "ready") return {};
  if (result.status === "held") {
    if (operation === inspectOperation) return { noReply: true };
    return {
      terminalMessage:
        `Архивный случай передан руководителю проекта на проверку. Источник ${event.sourceId}. ` +
        `Случай ${event.eventId}. Кандидат ${result.candidateId}. Аудит ${result.auditId}.`,
    };
  }
  if (
    ["eventMismatch", "candidateRejected", "captureExpired", "decisionConflict"].includes(
      result.reason,
    )
  )
    return { noReply: true };
  if (["archiveProofChanged", "attemptNotCurrent"].includes(result.reason))
    return { inspectAgain: true };
  return {
    terminalMessage: `Проверка архивного случая ${event.eventId} остановлена. Причина ${result.reason}.`,
  };
}

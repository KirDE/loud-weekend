import { validDispatchEvent } from "../lib/ingestion/import-event-transport.mjs";
import { readReviewEnvelope, runReviewProcess } from "./recipe-review-io.mjs";

export const inspectOperation = "inspectAdmissionEvent";
export const approveOperation = "approveAdmissionEvent";
export const holdOperation = "holdAdmissionEvent";
export const sshCommand = "festival-admission-review";

const digest = /^[a-f0-9]{64}$/;
const identifier = /^[a-zA-Z0-9_-]{1,160}$/;
const httpsUrl = /^https:\/\/[^\s]{1,455}$/;
const clock = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const matches = (value, pattern) => typeof value === "string" && pattern.test(value);
const keys = (value) => Object.keys(value).sort().join();

export function validAdmissionRequest(request) {
  const { event, operation, decisionSha256 } = request ?? {};
  if (event?.profile !== "admission" || !validDispatchEvent(event)) return false;
  return operation === inspectOperation
    ? keys(request) === "event,operation"
    : (operation === approveOperation || operation === holdOperation) &&
        keys(request) === "decisionSha256,event,operation" &&
        matches(decisionSha256, digest);
}

export async function readAdmissionRequest(source) {
  const request = await readReviewEnvelope(source);
  if (!validAdmissionRequest(request)) throw new Error("Invalid admission review request");
  return request;
}

function isBoundedProof(body) {
  const { documents, observation, products, changes, decisionSha256, editionYear } = body;
  const isDocument = (document) =>
    document &&
    matches(document.url, httpsUrl) &&
    matches(document.stepId, identifier) &&
    matches(document.observedAt, clock) &&
    matches(document.documentSha256, digest);
  const isEditionDate = (date) =>
    matches(date, /^\d{4}-\d{2}-\d{2}$/) && Number(date.slice(0, 4)) === editionYear;
  const { homepage, link, child } = observation ?? {};
  return (
    keys(body) === "changes,decisionSha256,documents,editionYear,observation,products,status" &&
    matches(decisionSha256, digest) &&
    Number.isInteger(editionYear) &&
    Array.isArray(documents) &&
    [1, 2].includes(documents.length) &&
    documents.every(isDocument) &&
    homepage?.documentSha256 === documents[0].documentSha256 &&
    homepage.stepId === documents[0].stepId &&
    isEditionDate(homepage.startDate) &&
    isEditionDate(homepage.endDate) &&
    homepage.startDate <= homepage.endDate &&
    link?.parentDocumentSha256 === homepage.documentSha256 &&
    (documents.length === 2
      ? link.outcome === "approved" &&
        link.targetUrl === documents[1].url &&
        child?.documentSha256 === documents[1].documentSha256 &&
        child.stepId === documents[1].stepId &&
        child.startDate === homepage.startDate &&
        child.endDate === homepage.endDate &&
        ["available", "soldOut", "unknown"].includes(child.stock)
      : link.outcome === "absent" && !child) &&
    Array.isArray(changes) &&
    changes.length <= 4 &&
    changes.every(
      ({ field, before, after }) =>
        ["startDate", "endDate", "ticketsUrl", "ticketStatus"].includes(field) &&
        (before === undefined || typeof before === "string") &&
        typeof after === "string",
    ) &&
    Array.isArray(products) &&
    products.length <= 4
  );
}

export function executeAdmissionRequest(command, args, request, launch, blockedExit = 0) {
  if (!validAdmissionRequest(request)) throw new Error("Invalid admission review request");
  const { status, body } = runReviewProcess(command, args, request, launch, blockedExit);
  if (
    status === blockedExit &&
    body?.status === "blocked" &&
    matches(body.reason, /^[A-Za-z]{1,64}$/)
  ) {
    const result = { status: "blocked", reason: body.reason };
    if (body.reason !== "evidenceUncertain") return result;
    if (matches(body.auditId, identifier)) return { ...result, auditId: body.auditId };
    throw new Error("Invalid admission review response");
  }
  if (status === 0 && body?.status === "approved") {
    const { auditId, publicationId, decisionSource } = body;
    if (
      matches(auditId, identifier) &&
      (publicationId === null || matches(publicationId, identifier)) &&
      ["administrator", "admissionEvent"].includes(decisionSource)
    )
      return { status: "approved", auditId, publicationId, decisionSource };
  }
  if (
    status === 0 &&
    request.operation === inspectOperation &&
    body?.status === "ready" &&
    isBoundedProof(body)
  )
    return body;
  throw new Error("Invalid admission review response");
}

export function admissionReplyDisposition(event, operation, result) {
  if (result.status === "ready") return {};
  const reference = `Кандидат ${event.candidateId}`;
  if (result.status === "approved") {
    if (operation !== approveOperation || result.decisionSource !== "admissionEvent")
      return { noReply: true };
    const disposition = result.publicationId
      ? `Данные о билетах обновлены. Публикация ${result.publicationId}.`
      : "Проверка данных о билетах завершена без изменений.";
    return { terminalMessage: `${disposition} ${reference}. Аудит ${result.auditId}.` };
  }
  if (
    ["attemptNotCurrent", "eventMismatch", "captureExpired", "candidateRejected"].includes(
      result.reason,
    ) ||
    (result.reason === "evidenceUncertain" && operation !== holdOperation)
  ) {
    return { noReply: true };
  }
  return {
    terminalMessage:
      `Проверка данных о билетах остановлена. ${reference}. Причина ${result.reason}.` +
      (result.auditId ? ` Аудит ${result.auditId}.` : ""),
  };
}

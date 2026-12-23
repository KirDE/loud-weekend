import {
  MAX_RECIPE_PROGRAM_BYTES,
  MAX_SEQUENCE_PAGES,
  PROGRAM_INPUT_BYTES,
  PROGRAM_PAGE_BYTES,
  REPAIR_CLIENT_MS,
  REPAIR_RESPONSE_BYTES,
} from "../lib/ingestion/program-budgets.ts";
import { validDispatchEvent } from "../lib/ingestion/import-event-transport.mjs";
import { artifact, validSource } from "./program-repair-command.mjs";
import { runReviewProcess } from "./recipe-review-io.mjs";

export const inspectProgramRevision = "inspectProgramRevision";
export const applyProgramRevision = "applyProgramRevision";

const digest = /^[a-f0-9]{64}$/u;
const identifier = /^[a-zA-Z0-9_-]{1,160}$/u;
const reasonCode = /^[A-Za-z_]{1,64}$/u;
const line = /^[^\p{Cc}]{1,500}$/u;
const matches = (value, pattern) => typeof value === "string" && pattern.test(value);
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const hasKeys = (value, keys) => Object.keys(value).sort().join() === keys;

export function validProgramRevisionRequest(request) {
  const { event, operation, caseSha256, source, verification } = request ?? {};
  if (
    event?.kind !== "recipe" ||
    !["candidate", "program-repair"].includes(event.profile) ||
    !validDispatchEvent(event)
  )
    return false;
  if (operation === inspectProgramRevision) return hasKeys(request, "event,operation");
  return (
    operation === applyProgramRevision &&
    matches(caseSha256, digest) &&
    validSource(source) &&
    (verification === undefined
      ? hasKeys(request, "caseSha256,event,operation,source")
      : hasKeys(request, "caseSha256,event,operation,source,verification") &&
        validSource(verification))
  );
}

function inspection(body, event) {
  const { eventId, caseSha256, reason, sourceUrl, festivalSlug, editionYear } = body;
  const { revision, generation, documents } = body;
  if (
    eventId !== event.eventId ||
    !matches(caseSha256, digest) ||
    !matches(reason, reasonCode) ||
    URL.parse(sourceUrl)?.protocol !== "https:" ||
    !matches(festivalSlug, identifier) ||
    ![editionYear, revision, generation].every(positive) ||
    !Array.isArray(documents) ||
    !documents.length ||
    documents.length > MAX_SEQUENCE_PAGES
  )
    throw new Error("Invalid program revision case");
  const pages = documents.map((page) => {
    const { role, url, format, observedAt } = page;
    if (
      !matches(role, /^[a-z][a-z0-9_-]{0,63}$/u) ||
      URL.parse(url)?.protocol !== "https:" ||
      !["html", "json", "text"].includes(format) ||
      Number.isNaN(Date.parse(observedAt))
    )
      throw new Error("Invalid program revision document");
    return { role, url, format, observedAt, ...artifact(page, PROGRAM_PAGE_BYTES) };
  });
  if (pages.reduce((sum, { text }) => sum + Buffer.byteLength(text), 0) > PROGRAM_INPUT_BYTES)
    throw new Error("Program revision evidence is too large");
  return {
    status: "readyRevision",
    eventId,
    caseSha256,
    reason,
    sourceUrl,
    festivalSlug,
    editionYear,
    revision,
    generation,
    program: artifact(body.program, MAX_RECIPE_PROGRAM_BYTES),
    ...(body.verification && {
      verification: artifact(body.verification, MAX_RECIPE_PROGRAM_BYTES),
    }),
    observation: artifact(body.observation, PROGRAM_PAGE_BYTES),
    documents: pages,
  };
}

export function executeProgramRevision(
  command,
  args,
  request,
  launch,
  blockedExit = 0,
  timeout = REPAIR_CLIENT_MS,
) {
  if (!validProgramRevisionRequest(request)) throw new Error("Invalid program revision request");
  const { status, body } = runReviewProcess(
    command,
    args,
    request,
    launch,
    blockedExit,
    REPAIR_RESPONSE_BYTES,
    timeout,
  );
  const { event } = request;
  if (status === blockedExit && body?.status === "blocked" && matches(body.reason, reasonCode)) {
    const { reason, noReply, failure, detail } = body;
    return {
      status: "blocked",
      reason,
      ...(noReply === true && { noReply }),
      ...(matches(failure, reasonCode) && { failure }),
      ...(matches(detail, line) && { detail }),
    };
  }
  if (status !== 0) throw new Error("Unexpected program revision response");
  if (request.operation === inspectProgramRevision && body?.status === "readyRevision")
    return inspection(body, event);
  const { eventId, auditId, revision, generation, terminalMessage } = body ?? {};
  if (
    body?.status !== "applied" ||
    eventId !== event.eventId ||
    !matches(auditId, identifier) ||
    ![revision, generation].every(positive) ||
    !matches(terminalMessage, line)
  )
    throw new Error("Unexpected program revision response");
  return {
    status: "applied",
    eventId,
    auditId,
    revision,
    generation,
    terminalMessage,
    ...(request.operation === inspectProgramRevision && { noReply: true }),
  };
}

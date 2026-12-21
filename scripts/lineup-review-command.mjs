import { PROGRAM_CLIENT_MS } from "../lib/ingestion/program-budgets.ts";
import { validDispatchEvent } from "../lib/ingestion/import-event-transport.mjs";
import { readReviewEnvelope, runReviewProcess } from "./recipe-review-io.mjs";

export const inspectOperation = "inspectLineupEvent";
export const approveOperation = "approveLineupEvent";
export const sshCommand = "festival-lineup-review";

const identifier = /^[a-zA-Z0-9_-]{1,160}$/;
const digest = /^[a-f0-9]{64}$/;
const matches = (value, pattern) => typeof value === "string" && pattern.test(value);
const hasKeys = (value, keys) =>
  value && typeof value === "object" && Object.keys(value).sort().join() === keys;
const positiveInt = (value) => Number.isSafeInteger(value) && value > 0;

export function validLineupRequest(request) {
  const { event, operation, proofSha256 } = request ?? {};
  if (
    event?.kind !== "recipe" ||
    event.profile !== "lineup" ||
    event.notice !== "review" ||
    !validDispatchEvent(event)
  )
    return false;
  if (operation === inspectOperation) return hasKeys(request, "event,operation");
  return (
    operation === approveOperation &&
    hasKeys(request, "event,operation,proofSha256") &&
    matches(proofSha256, digest)
  );
}

export async function readLineupRequest(source) {
  const request = await readReviewEnvelope(source);
  if (!validLineupRequest(request)) throw new Error("Invalid lineup review request");
  return request;
}

function inspectionProof(body) {
  const { editionId, editionYear, revision, generation } = body.binding ?? {};
  const {
    captureId,
    manifestSha256,
    sourceUrl,
    observedAt,
    documentSha256,
    startDate,
    endDate,
    creditCount,
    action,
    additions,
    proofSha256,
    coverage,
  } = body.proof ?? {};
  const agreesWithEdition = (date) =>
    matches(date, /^\d{4}-\d{2}-\d{2}$/) && Number(date.slice(0, 4)) === editionYear;
  const validAddition = (row) =>
    matches(row?.billingText, /^[^\p{Cc}]{1,500}$/u) &&
    ((hasKeys(row, "artistId,billingText") && matches(row.artistId, identifier)) ||
      (coverage === "partial" &&
        hasKeys(row, "billingText,officialActPath,ownerCount") &&
        row.ownerCount === 0 &&
        matches(row.officialActPath, /^\/(?!\/)[^\s?#\\]{1,2047}$/u)));
  if (
    !matches(editionId, identifier) ||
    ![editionYear, revision, generation, creditCount].every(positiveInt) ||
    creditCount > 150 ||
    !matches(captureId, identifier) ||
    ![manifestSha256, documentSha256, proofSha256].every((value) => matches(value, digest)) ||
    !matches(sourceUrl, /^https:\/\/[^\s]{1,2048}$/) ||
    !matches(observedAt, /^\d{4}-\d{2}-\d{2}T[^\s]{1,32}$/) ||
    !agreesWithEdition(startDate) ||
    !agreesWithEdition(endDate) ||
    startDate > endDate ||
    !["noChanges", "additions"].includes(action) ||
    (coverage !== undefined && coverage !== "partial") ||
    !Array.isArray(additions) ||
    additions.length > creditCount ||
    (action === "additions") !== additions.length > 0 ||
    additions.some((row) => !validAddition(row)) ||
    new Set(additions.map(({ billingText }) => billingText)).size !== additions.length
  )
    throw new Error("Invalid lineup review proof");
  return {
    status: "ready",
    binding: { editionId, editionYear, revision, generation },
    proof: {
      captureId,
      manifestSha256,
      sourceUrl,
      observedAt,
      documentSha256,
      startDate,
      endDate,
      creditCount,
      action,
      additions,
      proofSha256,
      ...(coverage && { coverage }),
    },
  };
}

export function executeLineupRequest(
  command,
  args,
  request,
  launch,
  blockedExit = 0,
  timeout = PROGRAM_CLIENT_MS,
) {
  if (!validLineupRequest(request)) throw new Error("Invalid lineup review request");
  const { status, body } = runReviewProcess(
    command,
    args,
    request,
    launch,
    blockedExit,
    384 * 1024,
    timeout,
  );
  if (
    status === blockedExit &&
    body?.status === "blocked" &&
    matches(body.reason, /^[A-Za-z]{1,64}$/)
  )
    return { status: "blocked", reason: body.reason };

  const inspection = request.operation === inspectOperation;
  if (status === 0 && inspection && body?.status === "ready") return inspectionProof(body);
  if (
    status === 0 &&
    body?.status === "approved" &&
    matches(body.auditId, identifier) &&
    (body.publicationId === null || matches(body.publicationId, identifier)) &&
    (body.decisionSource === "lineupEvent" ||
      (inspection && body.decisionSource === "administrator"))
  )
    return {
      status: "approved",
      auditId: body.auditId,
      publicationId: body.publicationId,
      decisionSource: body.decisionSource,
    };
  throw new Error("Unexpected lineup review response");
}

import { spawnSync } from "node:child_process";
import { validDispatchEvent } from "../lib/ingestion/import-event-transport.mjs";

export const inspectOperation = "inspectOrganizerEvent";
export const approveOperation = "approveOrganizerEvent";
export const sshCommand = "festival-organizer-review";

const identifier = /^[a-zA-Z0-9_-]{1,160}$/;
const digest = /^[a-f0-9]{64}$/;
const hasKeys = (value, keys) =>
  value && typeof value === "object" && Object.keys(value).sort().join() === keys;
const matches = (value, pattern) => typeof value === "string" && pattern.test(value);

export function validOrganizerSeal({ captureId, manifestSha256 }) {
  return matches(captureId, identifier) && matches(manifestSha256, digest);
}

export function validOrganizerIntent(intent) {
  return (
    hasKeys(intent, "captureId,manifestSha256,name") &&
    validOrganizerSeal(intent) &&
    typeof intent.name === "string" &&
    intent.name.length > 0 &&
    intent.name.length <= 150
  );
}

export function validOrganizerRequest(request) {
  if (
    !request ||
    request.event?.kind !== "recipe" ||
    request.event.notice !== "review" ||
    !validDispatchEvent(request.event)
  )
    return false;
  if (request.operation === inspectOperation) return hasKeys(request, "event,operation");
  return (
    request.operation === approveOperation &&
    hasKeys(request, "event,intent,operation") &&
    validOrganizerIntent(request.intent)
  );
}

export async function readOrganizerRequest(source) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of source) {
    bytes += chunk.length;
    if (bytes > 2048) throw new Error("Organizer review request too large");
    chunks.push(chunk);
  }
  const request = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
  );
  if (!validOrganizerRequest(request)) throw new Error("Invalid organizer review request");
  return request;
}

function inspectionProof(body) {
  const { intent, organizerEvidence, editionId, editionYear, revision, generation } = body;
  const { sourceUrl, observedAt, documentSha256, location, interval, excerpt } =
    organizerEvidence ?? {};
  const { stepId, section, valueLocation, editionLocation, observedYears } = location ?? {};
  const { startDate, endDate, selector } = interval ?? {};
  if (
    !validOrganizerIntent(intent) ||
    !matches(editionId, identifier) ||
    ![editionYear, revision, generation].every(
      (value) => Number.isSafeInteger(value) && value > 0,
    ) ||
    !matches(documentSha256, digest) ||
    !Array.isArray(observedYears) ||
    observedYears.length !== 1 ||
    observedYears[0] !== editionYear ||
    ![
      sourceUrl,
      observedAt,
      excerpt,
      stepId,
      section,
      valueLocation,
      editionLocation,
      startDate,
      endDate,
      selector,
    ].every((value) => typeof value === "string" && value.length > 0)
  ) {
    throw new Error("Invalid organizer review proof");
  }
  return {
    intent,
    editionId,
    editionYear,
    revision,
    generation,
    organizerEvidence: {
      sourceUrl,
      observedAt,
      documentSha256,
      location: { stepId, section, valueLocation, editionLocation, observedYears },
      interval: { startDate, endDate, selector },
      excerpt,
    },
  };
}

export function executeOrganizerRequest(
  command,
  args,
  request,
  launch = spawnSync,
  blockedExit = 0,
) {
  if (!validOrganizerRequest(request)) throw new Error("Invalid organizer review request");
  const { status, stdout, error } = launch(command, args, {
    input: JSON.stringify(request),
    encoding: "utf8",
    stdio: ["pipe", "pipe", "ignore"],
    timeout: 55_000,
    killSignal: "SIGKILL",
    maxBuffer: 16_384,
  });
  if (error || (status !== 0 && status !== blockedExit)) {
    throw new Error("Organizer review service unavailable");
  }
  const body = JSON.parse(stdout);
  if (
    status === blockedExit &&
    body?.status === "blocked" &&
    matches(body.reason, /^[A-Za-z]{1,64}$/)
  ) {
    return { status: "blocked", reason: body.reason };
  }
  const inspection = request.operation === inspectOperation;
  if (
    status === 0 &&
    body?.status === "approved" &&
    matches(body.auditId, identifier) &&
    (body.publicationId === null || matches(body.publicationId, identifier)) &&
    (body.decisionSource === "organizerEvent" || body.decisionSource === "administrator")
  ) {
    return {
      status: "approved",
      auditId: body.auditId,
      publicationId: body.publicationId,
      decisionSource: body.decisionSource,
      ...(inspection && inspectionProof(body)),
    };
  }
  if (status === 0 && inspection && body?.status === "ready") {
    return { status: "ready", ...inspectionProof(body) };
  }
  throw new Error("Unexpected organizer review response");
}

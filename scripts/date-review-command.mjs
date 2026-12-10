import { validDispatchEvent } from "../lib/ingestion/import-event-transport.mjs";
import { runReviewProcess } from "./recipe-review-io.mjs";

export const inspectDateOperation = "inspectDateEvent";
export const approveDateOperation = "approveDateEvent";

const id = /^[a-zA-Z0-9_-]{1,160}$/;
const digest = /^[a-f0-9]{64}$/;
const date = /^\d{4}-\d{2}-\d{2}$/;
const statementText = /^[^\p{Cc}]{1,1200}$/u;
const locator = /^[^\p{Cc}]{1,200}$/u;
const matches = (value, pattern) => typeof value === "string" && pattern.test(value);
const keys = (value) => Object.keys(value).sort().join();

export function validDateRequest(request) {
  const { event, operation, decisionSha256, confirmDateCorrection } = request ?? {};
  if (event?.kind !== "recipe" || event.profile !== "dates" || !validDispatchEvent(event))
    return false;
  if (operation === inspectDateOperation) return keys(request) === "event,operation";
  return (
    operation === approveDateOperation &&
    keys(request) === "confirmDateCorrection,decisionSha256,event,operation" &&
    matches(decisionSha256, digest) &&
    typeof confirmDateCorrection === "boolean"
  );
}

function inspection(body, event) {
  const { binding, intent, before, observation, witnesses, changes, requiresDateCorrection } = body;
  const { editionId, editionYear, festivalSlug, revision, generation } = binding ?? {};
  const { captureId, manifestSha256, decisionSha256 } = intent ?? {};
  const { url, observedAt, documentSha256, startDate, endDate, primaryStatement, stepId } =
    observation ?? {};
  const source = typeof url === "string" && url.length <= 2048 ? URL.parse(url) : null;
  const inEdition = (value) => matches(value, date) && Number(value.slice(0, 4)) === editionYear;
  const validBefore = (value) => value === null || matches(value, date);
  const validRevision = Number.isSafeInteger(revision) && revision > 0;
  if (
    editionId !== event.editionId ||
    generation !== event.generation ||
    !Number.isInteger(editionYear) ||
    editionYear < 2000 ||
    editionYear > 2100 ||
    !matches(festivalSlug, id) ||
    !validRevision ||
    captureId !== event.captureId ||
    manifestSha256 !== event.manifestSha256 ||
    !matches(decisionSha256, digest) ||
    source?.protocol !== "https:" ||
    source.origin + source.pathname !== url ||
    !matches(observedAt, /^\d{4}-\d{2}-\d{2}T[^\s]{1,32}$/) ||
    !matches(documentSha256, digest) ||
    !inEdition(startDate) ||
    !inEdition(endDate) ||
    startDate > endDate ||
    stepId !== "entry" ||
    !validBefore(before?.startDate) ||
    !validBefore(before?.endDate) ||
    !Array.isArray(witnesses) ||
    witnesses.length < 2 ||
    witnesses.length > 3 ||
    witnesses[0]?.kind !== "visible" ||
    witnesses[0].statement !== primaryStatement ||
    typeof requiresDateCorrection !== "boolean" ||
    !Array.isArray(changes)
  )
    throw new Error("Invalid date review proof");

  const exactWitnesses = witnesses.map((witness) => {
    const { kind, selector, statement, scope } = witness ?? {};
    if (
      !matches(statement, statementText) ||
      (kind === "title"
        ? selector !== "head > title" || scope !== undefined
        : kind !== "visible" || !matches(selector, locator))
    )
      throw new Error("Invalid date witness");
    if (scope === undefined) return { kind, selector, statement };
    const { selector: scopeSelector, label } = scope ?? {};
    if (
      !matches(scopeSelector, locator) ||
      (label !== undefined && (!matches(label?.selector, locator) || !matches(label.text, locator)))
    )
      throw new Error("Invalid date witness scope");
    return {
      kind,
      selector,
      statement,
      scope: {
        selector: scopeSelector,
        ...(label && { label: { selector: label.selector, text: label.text } }),
      },
    };
  });
  const exactChanges = Object.entries({ startDate, endDate })
    .filter(([field, value]) => before[field] !== value)
    .map(([field, value]) => ({
      field,
      before: before[field],
      after: value,
      reviewRequired: before[field] !== null,
    }));
  if (
    !exactChanges.length ||
    changes.length !== exactChanges.length ||
    exactChanges.some((expected, index) => {
      const actual = changes[index];
      return (
        actual?.field !== expected.field ||
        actual.kind !== "date_changed" ||
        (actual.before ?? null) !== expected.before ||
        actual.after !== expected.after ||
        actual.reviewRequired !== expected.reviewRequired
      );
    }) ||
    exactChanges.some(({ reviewRequired }) => reviewRequired) !== requiresDateCorrection
  )
    throw new Error("Invalid date review changes");

  return {
    status: "ready",
    binding: { editionId, editionYear, festivalSlug, revision, generation },
    intent: { captureId, manifestSha256, decisionSha256 },
    observation: { url, observedAt, documentSha256, startDate, endDate, primaryStatement, stepId },
    before: { startDate: before.startDate, endDate: before.endDate },
    witnesses: exactWitnesses,
    changes: exactChanges.map(({ field, before, after, reviewRequired }) => ({
      field,
      kind: "date_changed",
      ...(before !== null && { before }),
      after,
      reviewRequired,
    })),
    requiresDateCorrection,
  };
}

export function executeDateRequest(command, args, request, launch, blockedExit = 0) {
  if (!validDateRequest(request)) throw new Error("Invalid date review request");
  const { status, body } = runReviewProcess(command, args, request, launch, blockedExit, 32_768);
  if (
    status === blockedExit &&
    body?.status === "blocked" &&
    matches(body.reason, /^[A-Za-z]{1,64}$/)
  )
    return { status: "blocked", reason: body.reason };
  if (status === 0 && request.operation === inspectDateOperation && body?.status === "ready")
    return inspection(body, request.event);
  if (
    status === 0 &&
    body?.status === "approved" &&
    ["dateEvent", "administrator"].includes(body.decisionSource) &&
    matches(body.auditId, id) &&
    matches(body.publicationId, id)
  )
    return {
      status: "approved",
      auditId: body.auditId,
      publicationId: body.publicationId,
      decisionSource: body.decisionSource,
    };
  throw new Error("Unexpected date review response");
}

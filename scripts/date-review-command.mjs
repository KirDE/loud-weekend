import { PROGRAM_CLIENT_MS } from "../lib/ingestion/program-budgets.ts";
import { editionDateProblem, isCalendarDate } from "../lib/domain/edition-dates.ts";
import {
  candidateDatePayloadFits,
  candidateResponseLimit,
  candidateRosterLimit,
  pageRosterEffects,
  validDispatchEvent,
  validRosterEvidence,
  validRosterCreditText,
} from "../lib/ingestion/import-event-transport.mjs";
import { runReviewProcess } from "./recipe-review-io.mjs";

export const inspectDateOperation = "inspectDateEvent";
export const approveDateOperation = "approveDateEvent";
export const inspectCandidateOperation = "inspectProgramCandidateEvent";
export const approveCandidateOperation = "approveProgramCandidateEvent";
export const approveRosterOperation = "approveProgramRosterEvent";
export const approveCampingOperation = "approveProgramCampingEvent";
export const approveFactsOperation = "approveProgramFactsEvent";
export const holdCandidateOperation = "holdProgramCandidateEvent";

/** Reviewed edition facts. An unchanged observation is approved without a publication. */
const factDecisions = ["camping", "editionFacts"];
const scopedApprovals = {
  rosterAdditions: approveRosterOperation,
  pageRosterAdditions: approveRosterOperation,
  camping: approveCampingOperation,
  editionFacts: approveFactsOperation,
};
const id = /^[a-zA-Z0-9_-]{1,160}$/;
const digest = /^[a-f0-9]{64}$/;
const date = /^\d{4}-\d{2}-\d{2}$/;
const statementText = /^[^\p{Cc}]{1,1200}$/u;
const locator = /^[^\p{Cc}]{1,200}$/u;
const matches = (value, pattern) => typeof value === "string" && pattern.test(value);
const keys = (value) => Object.keys(value).sort().join();

export function validDateRequest(request) {
  const { event, operation, decisionSha256, confirmDateCorrection } = request ?? {};
  if (
    event?.kind !== "recipe" ||
    !["dates", "candidate"].includes(event.profile) ||
    !validDispatchEvent(event)
  )
    return false;
  const candidate = event.profile === "candidate";
  const scopedApproval = scopedApprovals[event.decision];
  if (scopedApproval)
    return operation === inspectCandidateOperation
      ? keys(request) === "event,operation"
      : operation === scopedApproval &&
          keys(request) === "decisionSha256,event,operation" &&
          matches(decisionSha256, digest);
  if (event.decision) {
    return operation === inspectCandidateOperation
      ? keys(request) === "event,operation"
      : operation === holdCandidateOperation &&
          keys(request) === "decisionSha256,event,operation" &&
          matches(decisionSha256, digest);
  }
  if (operation === (candidate ? inspectCandidateOperation : inspectDateOperation))
    return keys(request) === "event,operation";
  return (
    operation === (candidate ? approveCandidateOperation : approveDateOperation) &&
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

function candidateInspection(body, event) {
  const { binding, intent, before, after, changes, evidence, requiresDateCorrection } = body;
  const edition = binding?.editionYear;
  const validBefore = (value) => value === null || isCalendarDate(value);
  const fields = [
    "startDate",
    "endDate",
    "lineup",
    "headliners",
    "ticketsUrl",
    "ticketStatus",
    "status",
    "city",
  ];
  if (
    binding?.editionId !== event.editionId ||
    binding?.generation !== event.generation ||
    !matches(binding.festivalSlug, id) ||
    !Number.isInteger(edition) ||
    edition < 2000 ||
    edition > 2100 ||
    !Number.isSafeInteger(binding.revision) ||
    binding.revision < 1 ||
    intent?.captureId !== event.captureId ||
    intent?.manifestSha256 !== event.manifestSha256 ||
    !matches(intent.decisionSha256, digest) ||
    requiresDateCorrection !== true ||
    !validBefore(before?.startDate) ||
    !validBefore(before?.endDate) ||
    !isCalendarDate(after?.startDate) ||
    !isCalendarDate(after?.endDate) ||
    editionDateProblem(edition, after.startDate, after.endDate) ||
    !candidateDatePayloadFits(after, changes, evidence)
  )
    throw new Error("Invalid whole candidate proof");
  const changedDates = Object.keys(after).filter((field) => before[field] !== after[field]);
  if (
    !changedDates.some((field) => before[field] !== null) ||
    changes.some(
      ({ field, reviewRequired, kind }) =>
        !fields.includes(field) ||
        !matches(kind, /^[a-z_]{1,48}$/) ||
        typeof reviewRequired !== "boolean" ||
        (reviewRequired && !changedDates.includes(field)),
    ) ||
    !changedDates.every(
      (field) =>
        changes.filter(
          (change) =>
            change.field === field &&
            change.kind === "date_changed" &&
            (change.before ?? null) === before[field] &&
            change.after === after[field],
        ).length === 1,
    ) ||
    evidence.some(
      ({ field, sourceUrl, observedAt, contentHash, adapter }) =>
        !fields.includes(field) ||
        !matches(sourceUrl, /^https:\/\/[^\s]{1,2040}$/) ||
        !matches(observedAt, /^\d{4}-\d{2}-\d{2}T[^\s]{1,32}$/) ||
        !matches(contentHash, digest) ||
        adapter !== "recipe-program",
    )
  )
    throw new Error("Invalid whole candidate changes");
  return {
    status: "ready",
    binding,
    intent,
    before,
    after,
    changes,
    evidence,
    requiresDateCorrection: true,
  };
}

function artistCreationProof(proof, article, interval, proposed) {
  const { role, sourceUrl, observedAt, contentHash, verificationSha256, credits } = proof ?? {};
  const origin = URL.parse(sourceUrl ?? "")?.origin;
  if (
    role !== "entry" ||
    !matches(sourceUrl, /^https:\/\/[^\s]{1,2040}$/) ||
    !origin ||
    origin !== URL.parse(article.sourceUrl)?.origin ||
    sourceUrl === article.sourceUrl ||
    !matches(observedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/) ||
    observedAt > article.observedAt ||
    !matches(contentHash, digest) ||
    !matches(verificationSha256, digest) ||
    proof.interval?.startDate !== interval.startDate ||
    proof.interval?.endDate !== interval.endDate ||
    !Array.isArray(credits) ||
    !credits.length ||
    credits.length > 150
  )
    throw new Error("Invalid artist creation evidence");
  const index = (value) => Number.isInteger(value) && value >= 0 && value < 150;
  const names = new Set();
  const visible = new Set();
  const performers = new Set();
  const confirmed = credits.map(({ name, visibleIndex, performerIndex }) => {
    if (
      !matches(name, locator) ||
      names.has(name) ||
      !index(visibleIndex) ||
      visible.has(visibleIndex) ||
      !index(performerIndex) ||
      performers.has(performerIndex)
    )
      throw new Error("Invalid artist creation credit");
    names.add(name);
    visible.add(visibleIndex);
    performers.add(performerIndex);
    return { name, visibleIndex, performerIndex };
  });
  const ordered = confirmed.filter(({ name }) => proposed.includes(name));
  if (ordered.length !== proposed.length || ordered.some(({ name }, i) => name !== proposed[i]))
    throw new Error("Invalid artist creation order");
  return {
    role,
    sourceUrl,
    observedAt,
    contentHash,
    verificationSha256,
    interval,
    credits: confirmed,
  };
}

function validateReviewBinding({ binding, intent }, event) {
  const { editionYear } = binding ?? {};
  if (
    binding?.editionId !== event.editionId ||
    binding?.generation !== event.generation ||
    !matches(binding.festivalSlug, id) ||
    !Number.isInteger(editionYear) ||
    editionYear < 2000 ||
    editionYear > 2100 ||
    !Number.isSafeInteger(binding.revision) ||
    binding.revision < 1 ||
    intent?.captureId !== event.captureId ||
    intent?.manifestSha256 !== event.manifestSha256 ||
    !matches(intent.decisionSha256, digest)
  )
    throw new Error("Invalid candidate review binding");
  return editionYear;
}

const localized = (description) =>
  ["en", "de", "ru"].every((locale) => matches(description?.[locale], /^[^\p{Cc}]{1,2000}$/u));
const validFact = {
  camping: ({ field, description, earliestDate }, editionYear) =>
    field === "arrival"
      ? matches(earliestDate, date) && earliestDate.startsWith(editionYear + "-")
      : matches(field, id) && localized(description),
  arrival: ({ kind, description }) => matches(kind, id) && localized(description),
  venue: ({ name, latitude, longitude }) =>
    matches(name, locator) &&
    [latitude, longitude].every(Number.isFinite) &&
    Math.abs(latitude) <= 85.051129 &&
    Math.abs(longitude) <= 180,
  overview: ({ summary }) => localized(summary),
  saleStart: ({ opensOn, opensAt }, editionYear) =>
    matches(opensOn, date) &&
    opensOn <= editionYear + "-12-31" &&
    (opensAt === undefined || matches(opensAt, /^(?:[01]\d|2[0-3]):[0-5]\d$/)),
  ticketCategories: ({ key, kind, label, status, price, saleDateText, excerpt, days, stockText }) =>
    matches(key, /^[a-z0-9]+(?:-[a-z0-9]+)*$/) &&
    ["full_pass", "day_pass", "standard_pass", "camping", "vip"].includes(kind) &&
    ["available", "sold_out", "not_on_sale", "unknown"].includes(status) &&
    matches(label, /^[^\p{Cc}]{1,80}$/u) &&
    matches(excerpt, /^[^\p{Cc}]{1,500}$/u) &&
    (price === undefined ||
      (Number.isSafeInteger(price?.amountMinor) &&
        price.amountMinor >= 0 &&
        matches(price.currency, /^[A-Z]{3}$/) &&
        (price.fees === undefined || price.fees === "included"))) &&
    (days === undefined || (Number.isInteger(days) && days > 0 && kind !== "day_pass")) &&
    (saleDateText === undefined || matches(saleDateText, /^[^\p{Cc}]{1,120}$/u)) &&
    (status === "available") === (stockText !== undefined) &&
    (stockText === undefined ||
      (matches(stockText, /^[^\p{Cc}]{1,120}$/u) && excerpt.includes(stockText))),
};

function editionFactsInspection(body, event) {
  const camping = event.decision === "camping";
  const { binding, intent, evidence } = body;
  const names = camping
    ? ["camping", "campingFingerprint", "requiresCampingApproval"]
    : ["observation", "factsFingerprint", "requiresFactsApproval"];
  const [observation, factsFingerprint, requiresApproval] = names.map((name) => body[name]);
  const factKind = camping ? "camping" : body.factKind;
  const editionYear = validateReviewBinding(body, event);
  const url = typeof observation?.sourceUrl === "string" ? URL.parse(observation.sourceUrl) : null;
  if (
    requiresApproval !== true ||
    !matches(factsFingerprint, digest) ||
    !Object.hasOwn(validFact, factKind) ||
    camping !== (factKind === "camping") ||
    observation?.editionId !== event.editionId ||
    observation.editionYear !== editionYear ||
    observation.festivalSlug !== binding.festivalSlug ||
    !matches(observation.city, locator) ||
    !matches(observation.countryCode, /^[A-Z]{2}$/) ||
    url?.protocol !== "https:" ||
    url.origin + url.pathname !== observation.sourceUrl ||
    url.hostname.replace(/^www\./, "") !== observation.organizerHost ||
    evidence?.field !== factKind ||
    evidence.sourceUrl !== observation.sourceUrl ||
    !matches(evidence.contentHash, digest) ||
    !matches(evidence.observedAt, /^\d{4}-\d{2}-\d{2}T[^\s]{1,32}$/) ||
    evidence.observedAt.slice(0, 10) !== observation.checkedOn ||
    evidence.adapter !== factKind + "-guidance-v1" ||
    !Array.isArray(observation.facts) ||
    !observation.facts.length ||
    observation.facts.length > 20 ||
    new Set(observation.facts.map(({ key, field, kind }) => [field ?? kind, key].join(" ")))
      .size !== observation.facts.length ||
    !observation.facts.every((fact) => validFact[factKind](fact, editionYear))
  )
    throw new Error("Invalid edition facts review proof");
  return {
    status: "ready",
    binding,
    intent,
    evidence,
    ...(!camping && { factKind }),
    ...Object.fromEntries(names.map((name) => [name, body[name]])),
  };
}

function reviewedRosterCredits(credits, artists) {
  const ids = new Set();
  const rawNames = new Set();
  let next = 0;
  if (!Array.isArray(credits) || credits.length > 150) throw new Error("Invalid source credits");
  const checked = credits.map(({ raw, label, id: artistId, name }) => {
    if (
      !matches(artistId, id) ||
      ids.has(artistId) ||
      ![raw, label, name].every((text) => matches(text, locator)) ||
      (raw !== label && label !== name)
    )
      throw new Error("Invalid reviewed source credit");
    ids.add(artistId);
    rawNames.add(raw.normalize("NFC").toLowerCase());
    if (artists[next]?.id === artistId && artists[next].name === name) next++;
    return { raw, label, id: artistId, name };
  });
  if (rawNames.size !== credits.length || next !== artists.length)
    throw new Error("Source credits do not match ordered additions");
  return checked;
}

function rosterInspection(body, event) {
  const { binding, intent, interval, additions, requiresRosterApproval, pageEvidence, effects } =
    body;
  const pageSequence = event.decision === "pageRosterAdditions";
  const editionYear = validateReviewBinding(body, event);
  const unknownDates =
    !pageSequence &&
    additions?.[0]?.reviewedCredits !== undefined &&
    interval?.startDate === null &&
    interval?.endDate === null;
  if (
    requiresRosterApproval !== true ||
    (!unknownDates &&
      (!isCalendarDate(interval?.startDate) ||
        !isCalendarDate(interval?.endDate) ||
        editionDateProblem(editionYear, interval.startDate, interval.endDate))) ||
    !Array.isArray(additions) ||
    additions.length < 1 ||
    additions.length > 2
  )
    throw new Error("Invalid roster review proof");
  if (
    pageSequence
      ? !Array.isArray(pageEvidence) ||
        pageEvidence.length > 80 ||
        !pageEvidence.some((item) => item?.field === "startDate") ||
        !pageEvidence.some((item) => item?.field === "endDate") ||
        pageEvidence.some(
          (item) =>
            ![
              "startDate",
              "endDate",
              "headliners",
              "lineup",
              "ticketsUrl",
              "ticketStatus",
              "status",
              "city",
            ].includes(item?.field) || !validRosterEvidence(item),
        )
      : pageEvidence !== undefined || effects !== undefined
  )
    throw new Error("Invalid page sequence evidence");
  const fields = new Set();
  const ids = new Set();
  const groups = additions.map((group) => {
    const { field, artists, evidence, creationEvidence, reviewedCredits } = group;
    if (
      !["headliners", "lineup"].includes(field) ||
      fields.has(field) ||
      !Array.isArray(artists) ||
      artists.length < 1 ||
      artists.length > candidateRosterLimit ||
      evidence?.field !== field ||
      !validRosterEvidence(evidence) ||
      (pageSequence &&
        !pageEvidence.some(
          (item) =>
            keys(item) === keys(evidence) &&
            Object.keys(evidence).every((key) => item[key] === evidence[key]),
        ))
    )
      throw new Error("Invalid roster review additions");
    fields.add(field);
    const proposed = [];
    const names = artists.map(({ id: artistId, name, ownerCount, billingText }) => {
      if (pageSequence ? !validRosterCreditText(billingText) : billingText !== undefined)
        throw new Error("Invalid roster review credit");
      const credit = pageSequence ? { billingText } : {};
      if (
        artistId === null &&
        ownerCount === 0 &&
        (pageSequence ? billingText === name : field === "lineup" && additions.length === 1) &&
        matches(name, locator)
      ) {
        proposed.push(name);
        return { id: null, name, ownerCount, ...credit };
      }
      if (
        !matches(artistId, id) ||
        ids.has(artistId) ||
        !matches(name, locator) ||
        ownerCount !== undefined
      )
        throw new Error("Invalid roster review artist");
      ids.add(artistId);
      return { id: artistId, name, ...credit };
    });
    if ((creationEvidence !== undefined) !== (!pageSequence && Boolean(proposed.length)))
      throw new Error("Incomplete artist creation proof");
    if (
      reviewedCredits !== undefined &&
      (pageSequence || field !== "lineup" || additions.length !== 1 || proposed.length)
    )
      throw new Error("Invalid source credit scope");
    const { sourceUrl, observedAt, contentHash, excerpt } = evidence;
    return {
      field,
      artists: names,
      ...(reviewedCredits !== undefined && {
        reviewedCredits: reviewedRosterCredits(reviewedCredits, names),
      }),
      ...(!pageSequence &&
        proposed.length && {
          creationEvidence: artistCreationProof(creationEvidence, evidence, interval, proposed),
        }),
      evidence: { field, adapter: "recipe-program", sourceUrl, observedAt, contentHash, excerpt },
    };
  });
  const expectedEffects = pageRosterEffects(
    groups.some(({ artists }) => artists.some(({ id }) => id === null)),
  );
  if (
    pageSequence &&
    (!Array.isArray(effects) ||
      effects.length !== expectedEffects.length ||
      expectedEffects.some((effect, index) => effects[index] !== effect))
  )
    throw new Error("Invalid page roster effects");
  return {
    status: "ready",
    binding,
    intent,
    interval,
    additions: groups,
    ...(pageSequence && { pageEvidence, effects: expectedEffects }),
    requiresRosterApproval: true,
  };
}

function artistNameConflicts({ nameConflictCount, nameConflicts }) {
  if (
    !Number.isSafeInteger(nameConflictCount) ||
    !Array.isArray(nameConflicts) ||
    !nameConflicts.length ||
    nameConflicts.length > Math.min(8, nameConflictCount)
  )
    throw new Error("Invalid artist name conflicts");
  const checked = nameConflicts.map(({ name, artists }) => {
    if (
      !validRosterCreditText(name) ||
      !Array.isArray(artists) ||
      artists.length > 8 ||
      artists.some(
        (artist) =>
          (artist?.id !== null && !matches(artist?.id, id)) || !validRosterCreditText(artist.name),
      )
    )
      throw new Error("Invalid artist name conflict");
    return { name, artists: artists.map(({ id: artistId, name }) => ({ id: artistId, name })) };
  });
  return { nameConflictCount, nameConflicts: checked };
}

export function executeDateRequest(
  command,
  args,
  request,
  launch,
  blockedExit = 0,
  timeout = PROGRAM_CLIENT_MS,
) {
  if (!validDateRequest(request)) throw new Error("Invalid date review request");
  const limit = request.event.profile === "candidate" ? candidateResponseLimit : 32_768;
  const { status, body } = runReviewProcess(
    command,
    args,
    request,
    launch,
    blockedExit,
    limit,
    timeout,
  );
  if (
    status === blockedExit &&
    body?.status === "blocked" &&
    matches(body.reason, /^[A-Za-z]{1,64}$/)
  )
    return {
      status: "blocked",
      reason: body.reason,
      ...(body.reason === "artistNameConflict" && artistNameConflicts(body)),
    };
  const complete = request.event.decision === "completeCandidateHold";
  if (
    status === 0 &&
    (complete || ["warningHold", "admissionWarningHold"].includes(request.event.decision))
  ) {
    const reason = complete
      ? "unresolvedCandidate"
      : request.event.decision === "admissionWarningHold"
        ? "ordinaryAdmissionUnproven"
        : "noFacts";
    if (body?.status === "held" && body.reason === reason && matches(body.auditId, id))
      return { status: "held", reason, auditId: body.auditId };
    if (
      request.operation !== inspectCandidateOperation ||
      body?.status !== "ready" ||
      body.reason !== reason ||
      !matches(body.decisionSha256, digest) ||
      !Number.isInteger(body.editionYear) ||
      body.editionYear < 2000 ||
      body.editionYear > 2100 ||
      !Number.isSafeInteger(body.revision) ||
      body.revision < 1 ||
      !Number.isSafeInteger(body.warningCount) ||
      body.warningCount < (complete ? 0 : 1) ||
      (!complete && body.warningCount > 80) ||
      (complete &&
        (!matches(body.planSha256, digest) ||
          !Number.isSafeInteger(body.changeCount) ||
          body.changeCount < 0 ||
          !Number.isSafeInteger(body.reasonCount) ||
          body.reasonCount < 1 ||
          !Array.isArray(body.reviewReasons) ||
          body.reviewReasons.length > Math.min(8, body.reasonCount) ||
          body.reviewReasons.some((reason) => !matches(reason, /^[^\p{Cc}]{1,320}$/u)))) ||
      !Array.isArray(body.warnings) ||
      body.warnings.length > Math.min(8, body.warningCount) ||
      body.warnings.some((warning) => !matches(warning, /^[^\p{Cc}]{1,320}$/u))
    )
      throw new Error("Invalid candidate diagnostic proof");
    return {
      status: "ready",
      reason,
      decisionSha256: body.decisionSha256,
      editionYear: body.editionYear,
      revision: body.revision,
      warningCount: body.warningCount,
      warnings: body.warnings,
      ...(complete && {
        planSha256: body.planSha256,
        changeCount: body.changeCount,
        reasonCount: body.reasonCount,
        reviewReasons: body.reviewReasons,
      }),
      ...(complete && body.nameConflictCount !== undefined && artistNameConflicts(body)),
    };
  }
  if (status === 0 && body?.status === "ready") {
    if (request.operation === inspectDateOperation) return inspection(body, request.event);
    if (
      request.operation === inspectCandidateOperation &&
      factDecisions.includes(request.event.decision)
    )
      return editionFactsInspection(body, request.event);
    if (request.operation === inspectCandidateOperation)
      return ["rosterAdditions", "pageRosterAdditions"].includes(request.event.decision)
        ? rosterInspection(body, request.event)
        : candidateInspection(body, request.event);
  }
  if (
    status === 0 &&
    body?.status === "approved" &&
    [
      request.event.profile === "candidate" ? "candidateEvent" : "dateEvent",
      "administrator",
    ].includes(body.decisionSource) &&
    matches(body.auditId, id) &&
    (matches(body.publicationId, id) ||
      (factDecisions.includes(request.event.decision) && body.publicationId === null))
  )
    return {
      status: "approved",
      auditId: body.auditId,
      publicationId: body.publicationId,
      decisionSource: body.decisionSource,
    };
  throw new Error("Unexpected date review response");
}

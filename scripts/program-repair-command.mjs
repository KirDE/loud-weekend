import { repairArtifactText } from "../lib/ingestion/program-repair-wire.ts";
import { createHash } from "node:crypto";
import { validDispatchEvent } from "../lib/ingestion/import-event-transport.mjs";
import { registeredFollowRoute } from "../lib/ingestion/registered-follow-route.mjs";
import {
  pageFormat,
  publicPagePin,
  pageLogo,
  logoProjection,
  logoOrderMatches,
  publicLogoPin,
} from "../lib/ingestion/public-page-route.mjs";
import {
  isProgramDeclaration,
  MAX_RECIPE_PROGRAM_BYTES,
  MAX_SEQUENCE_PAGES,
  PROGRAM_PAGE_BYTES as pageBytes,
  SEQUENCE_BODY_BYTES as sequenceBytes,
  REPAIR_REQUEST_BYTES,
  REPAIR_RESPONSE_BYTES,
  REPAIR_CLIENT_MS,
} from "../lib/ingestion/program-budgets.ts";
import { runReviewProcess } from "./recipe-review-io.mjs";

export const inspectProgramRepair = "inspectProgramRepairEvent";
export const applyProgramRepair = "applyProgramRepairEvent";
export const programRepairSourceLimit = MAX_RECIPE_PROGRAM_BYTES;
export const programRepairMaxPages = MAX_SEQUENCE_PAGES;
export const programRepairRequestLimit = REPAIR_REQUEST_BYTES;

const digest = /^[a-f0-9]{64}$/u;
const identifier = /^[a-zA-Z0-9_-]{1,160}$/u;
const reasonCode = /^[A-Za-z]{1,64}$/u;
const line = /^[^\p{Cc}]{1,500}$/u;
const matches = (value, pattern) => typeof value === "string" && pattern.test(value);
const hasKeys = (value, keys) => Object.keys(value).sort().join() === keys;
export const textSha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");

export const validSource = (source) =>
  typeof source === "string" &&
  !!source.trim() &&
  !source.includes("\0") &&
  source.isWellFormed() &&
  Buffer.byteLength(source, "utf8") <= programRepairSourceLimit;

export function validProgramRepairRequest(request) {
  const { event, operation, caseId, source, verification } = request ?? {};
  if (event?.kind !== "recipe" || event.profile !== "program-repair" || !validDispatchEvent(event))
    return false;
  if (operation === inspectProgramRepair) return hasKeys(request, "event,operation");
  return (
    operation === applyProgramRepair &&
    (verification === undefined
      ? hasKeys(request, "caseId,event,operation,source")
      : hasKeys(request, "caseId,event,operation,source,verification") &&
        validSource(verification)) &&
    matches(caseId, identifier) &&
    validSource(source)
  );
}

export function artifact(item, limit) {
  const { sha256 } = item ?? {};
  const text = repairArtifactText(item?.text, limit);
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

function linkedArtifact(item, origin, { html, maxBytes, exactUrl }) {
  const { url, observedAt, role } = item ?? {};
  const address = URL.parse(url ?? "");
  if (
    !matches(url, /^https:\/\/[^\s]{1,2048}$/u) ||
    address?.origin !== origin ||
    address.username ||
    address.password ||
    (exactUrl ? url !== exactUrl : address.search) ||
    address.hash ||
    address.href !== url ||
    (html && !matches(role, /^[a-z][a-z0-9_-]{0,63}$/u)) ||
    !matches(observedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u)
  )
    throw new Error("Invalid linked program repair evidence");
  return { url, observedAt, ...(html && { role }), ...artifact(item, maxBytes) };
}

function repairPages(
  { pageSequence, sourceUrl, healthy, failed, optionalHtml, ticketSupplement },
  origin,
) {
  const reject = () => {
    throw new Error("Invalid page sequence repair evidence");
  };
  const { maxPages, routes } = pageSequence;
  const path = (value) =>
    matches(value, /^\/(?:[A-Za-z0-9_~-][A-Za-z0-9._~-]*(?:\/|$))*$/u) && value.length <= 200;
  const entry = new URL(sourceUrl);
  if (
    optionalHtml !== undefined ||
    ticketSupplement !== undefined ||
    sourceUrl !== origin + entry.pathname ||
    entry.port ||
    !path(entry.pathname) ||
    !hasKeys(pageSequence, "maxPages,routes") ||
    !Number.isInteger(maxPages) ||
    maxPages < 2 ||
    maxPages > programRepairMaxPages ||
    !Array.isArray(routes) ||
    !routes.length ||
    routes.length > 16
  )
    reject();
  const fixed = new Set([sourceUrl]);
  let logoRoute;
  for (const route of routes) {
    const pinnedLogo = hasKeys(route, "format,logo,url");
    if (pinnedLogo) {
      const { logo, url } = route;
      if (
        logoRoute ||
        route.format !== "json" ||
        !publicLogoPin(url) ||
        !logo ||
        !hasKeys(logo, "contentType,parentPath,selector,sha256") ||
        !path(logo.parentPath) ||
        !matches(logo.sha256, digest) ||
        logo.contentType !== "image/png" ||
        !matches(logo.selector, /^[a-zA-Z0-9_#. >-]{1,120}$/u)
      )
        reject();
      logoRoute = route;
    }
    if (pinnedLogo || hasKeys(route, "format,path") || hasKeys(route, "format,url")) {
      const url = "url" in route ? route.url : origin + route.path;
      if (
        ("url" in route ? !publicPagePin(url) : !path(route.path)) ||
        fixed.has(url) ||
        !["html", "json"].includes(route.format)
      )
        reject();
      fixed.add(url);
    } else {
      if (
        !(
          hasKeys(route, "prefix,selector") ||
          (hasKeys(route, "format,prefix,selector") && route.format === "text")
        ) ||
        !path(route.prefix) ||
        !route.prefix.endsWith("/") ||
        !matches(route.selector, /^[a-zA-Z0-9_#. >-]{1,120}$/u)
      )
        reject();
    }
  }
  const validTime = (time) =>
    matches(time, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u) &&
    Number.isFinite(Date.parse(time)) &&
    new Date(time).toISOString() === time;
  function capture(item) {
    const { observedAt, sequenceSha256, extraDocuments } = item;
    if (
      !hasKeys(item, "extraDocuments,observedAt,sequenceSha256,sha256,text") ||
      !validTime(observedAt) ||
      !Array.isArray(extraDocuments) ||
      extraDocuments.length >= maxPages
    )
      reject();
    const first = artifact(item, pageBytes);
    if (!first.text.trim()) reject();
    let remaining = sequenceBytes - Buffer.byteLength(first.text);
    const vector = [["entry", sourceUrl, "html", observedAt, first.sha256]];
    const urls = new Set([sourceUrl]);
    const documents = extraDocuments.map((part, index) => {
      if (!hasKeys(part, "format,observedAt,role,sha256,text,url")) reject();
      const pin = fixed.has(part.url) && part.url !== sourceUrl;
      const doc = linkedArtifact(part, pin ? new URL(part.url).origin : origin, {
        html: true,
        maxBytes: pageBytes,
        exactUrl: pin ? part.url : undefined,
      });
      const { role, url, sha256, text } = doc;
      const format = pageFormat(origin, routes, url);
      const logo = pageLogo(routes, url);
      if (logo && text !== logoProjection(url, logo.sha256)) reject();
      remaining -= Buffer.byteLength(text);
      if (
        remaining < 0 ||
        !text.trim() ||
        role !== "page-" + (index + 1) ||
        !format ||
        part.format !== format ||
        urls.has(url) ||
        (!pin && url.length - origin.length > 200) ||
        !validTime(doc.observedAt) ||
        doc.observedAt < vector.at(-1)[3]
      )
        reject();
      urls.add(url);
      vector.push([role, url, format, doc.observedAt, sha256]);
      return { ...doc, format };
    });
    if (!logoOrderMatches(origin, routes, [...urls])) reject();
    if (textSha256(JSON.stringify(vector)) !== sequenceSha256) reject();
    return { ...first, observedAt, sequenceSha256, extraDocuments: documents };
  }
  return { pageSequence, healthy: capture(healthy), failed: capture(failed) };
}

function repairDocuments(body, origin) {
  if (body.pageSequence !== undefined) return repairPages(body, origin);
  const { optionalHtml, ticketSupplement, healthy, failed, sourceUrl } = body;
  const reject = () => {
    throw new Error("Invalid extra program repair evidence");
  };
  if (
    optionalHtml === true
      ? ticketSupplement !== undefined
      : optionalHtml !== undefined || !ticketSupplement
  )
    reject();
  const validUrl = (value) => {
    const url = URL.parse(value ?? "");
    return (
      url?.protocol === "https:" &&
      !url.port &&
      value === url.origin + url.pathname + url.search &&
      (!url.search || /^\?[a-zA-Z][a-zA-Z0-9_-]{0,31}=\d{1,32}$/u.test(url.search))
    );
  };
  const expected = [];
  if (ticketSupplement) {
    const { role, url, format, primary, purchaseUrl } = ticketSupplement;
    if (
      !hasKeys(
        ticketSupplement,
        primary ? "format,primary,purchaseUrl,role,url" : "format,purchaseUrl,role,url",
      )
    )
      reject();
    if (!validUrl(url) || !validUrl(purchaseUrl) || !["html", "json"].includes(format)) reject();
    if (primary) {
      if (
        !hasKeys(primary, "role,targetPath") ||
        !matches(primary.targetPath, /^\/[a-zA-Z0-9_~./-]{0,199}$/u)
      )
        reject();
      expected.push({ role: primary.role, url: origin + primary.targetPath, format: "html" });
    }
    expected.push({ role, url, format });
  }
  const capture = (item) => {
    const parts = item.extraDocuments;
    if (
      !Array.isArray(parts) ||
      !parts.length ||
      parts.length > 2 ||
      (ticketSupplement && parts.length !== expected.length)
    )
      reject();
    const roles = new Set(["entry"]);
    const urls = new Set([sourceUrl]);
    let previous;
    const extraDocuments = parts.map((part, index) => {
      const { role, format } = part;
      if (!matches(role, /^[a-z][a-z0-9_-]{0,63}$/u) || roles.has(role)) reject();
      roles.add(role);
      if (optionalHtml && part.absent === true && hasKeys(part, "absent,role"))
        return { role, absent: true };
      const pin = expected[index];
      if (
        part.absent !== undefined ||
        format !== (pin?.format ?? "html") ||
        (pin && pin.role !== role) ||
        urls.has(part.url) ||
        (previous && part.observedAt < previous)
      )
        reject();
      urls.add(part.url);
      previous = part.observedAt;
      return {
        ...linkedArtifact(part, pin ? new URL(pin.url).origin : origin, {
          html: true,
          exactUrl: pin?.url,
          maxBytes: pageBytes,
        }),
        format,
      };
    });
    return { ...artifact(item, pageBytes), extraDocuments };
  };
  const control = capture(healthy);
  const fault = capture(failed);
  if (
    control.extraDocuments.length !== fault.extraDocuments.length ||
    control.extraDocuments.some(({ role }, i) => fault.extraDocuments[i].role !== role)
  )
    reject();
  return {
    ...(optionalHtml ? { optionalHtml } : { ticketSupplement }),
    healthy: control,
    failed: fault,
  };
}

function repairInspection(body, event) {
  const {
    caseId,
    eventId,
    sourceUrl,
    editionYear,
    generation,
    revision,
    entryMaxBytes,
    requiredMaxBytes,
    program,
    healthy,
    failed,
  } = body;
  if (
    eventId !== event.eventId ||
    !matches(caseId, identifier) ||
    (body.originalFailure !== undefined && !matches(body.originalFailure, reasonCode)) ||
    !matches(sourceUrl, /^https:\/\/[^\s]{1,2048}$/u) ||
    ![editionYear, generation, revision].every((value) => Number.isSafeInteger(value) && value > 0)
  )
    throw new Error("Invalid program repair inspection");
  const keys = ["linkedText", "requiredHtml", "chainedHtml", "extraDocuments"];
  const pair = keys.filter((key) => healthy?.[key] !== undefined);
  if (pair.length > 1 || keys.some((key) => pair.includes(key) !== (failed?.[key] !== undefined)))
    throw new Error("Incomplete program repair pair");
  const [linkedKey] = pair;
  if (
    entryMaxBytes !== undefined &&
    (!isProgramDeclaration(entryMaxBytes) ||
      body.status !== "ready" ||
      linkedKey ||
      body.verification !== undefined)
  )
    throw new Error("Invalid program repair entry limit");
  const verifier =
    body.verification === undefined
      ? undefined
      : artifact(body.verification, programRepairSourceLimit);
  if (verifier && (linkedKey || body.status !== "ready" || !validSource(verifier.text)))
    throw new Error("Invalid program repair verifier");
  if ((body.status === "readyChain") !== (linkedKey === "chainedHtml"))
    throw new Error("Invalid chained program repair response");
  if (
    requiredMaxBytes !== undefined &&
    (!isProgramDeclaration(requiredMaxBytes) ||
      body.status !== "ready" ||
      linkedKey !== "requiredHtml")
  )
    throw new Error("Invalid program repair child limit");
  const linked = healthy?.[linkedKey];
  const origin = new URL(sourceUrl).origin;
  const documents = body.status === "readyDocuments";
  if (
    (body.pageSequence === undefined &&
      (healthy?.sequenceSha256 !== undefined || failed?.sequenceSha256 !== undefined)) ||
    documents !== (linkedKey === "extraDocuments") ||
    (!documents &&
      (body.ticketSupplement !== undefined ||
        body.optionalHtml !== undefined ||
        body.pageSequence !== undefined))
  )
    throw new Error("Invalid program repair document scope");
  const follow = registeredFollowRoute(body.followLinkPattern, editionYear);
  if (
    body.status === "readyFollow"
      ? !follow || linkedKey !== "requiredHtml" || linked?.role === "entry"
      : body.followLinkPattern !== undefined
  )
    throw new Error("Invalid registered follow rule");
  const captureChain = (item) => {
    if (!Array.isArray(item.chainedHtml) || item.chainedHtml.length !== 2)
      throw new Error("Invalid chained program repair evidence");
    const [first, terminal] = item.chainedHtml.map((part) =>
      linkedArtifact(part, origin, { html: true, maxBytes: pageBytes }),
    );
    if (
      first.role === "entry" ||
      terminal.role === "entry" ||
      first.role === terminal.role ||
      first.url === sourceUrl ||
      terminal.url === sourceUrl ||
      first.url === terminal.url ||
      first.observedAt > terminal.observedAt
    )
      throw new Error("Invalid chained program repair evidence");
    return { ...artifact(item, pageBytes), chainedHtml: [first, terminal] };
  };
  const chain = linkedKey === "chainedHtml" ? [captureChain(healthy), captureChain(failed)] : null;
  if (chain) {
    const [control, fault] = chain;
    if (
      control.chainedHtml[0].url !== fault.chainedHtml[0].url ||
      control.chainedHtml.some(({ role }, index) => role !== fault.chainedHtml[index].role)
    )
      throw new Error("Chained program repair roles changed");
  }
  const capture = (item) => {
    if (!linkedKey) return artifact(item, pageBytes);
    const requiredHtml = linkedKey === "requiredHtml";
    const part = linkedArtifact(item[linkedKey], origin, {
      html: requiredHtml,
      maxBytes: pageBytes,
    });
    const path = new URL(part.url).pathname;
    const matchesRoute = follow
      ? path.length <= 200 && part.url !== sourceUrl && part.url === origin + path && follow(path)
      : part.url === linked.url;
    if (
      !matchesRoute ||
      (requiredHtml &&
        (part.role === "entry" || part.role !== linked.role || part.url === sourceUrl))
    )
      throw new Error("Invalid linked program repair evidence");
    return { ...artifact(item, pageBytes), [linkedKey]: part };
  };
  return {
    status: body.status,
    ...(entryMaxBytes && { entryMaxBytes }),
    ...(requiredMaxBytes && { requiredMaxBytes }),
    ...(follow && { followLinkPattern: body.followLinkPattern }),
    caseId,
    eventId,
    ...(body.originalFailure && { originalFailure: body.originalFailure }),
    sourceUrl,
    editionYear,
    generation,
    revision,
    program: artifact(program, programRepairSourceLimit),
    ...(verifier && { verification: verifier }),
    ...(documents
      ? repairDocuments(body, origin)
      : {
          healthy: chain?.[0] ?? capture(healthy),
          failed: chain?.[1] ?? capture(failed),
        }),
  };
}

function matchesSubmission(request, { caseId, programSha256, verificationSha256 }) {
  return (
    request.operation === applyProgramRepair &&
    request.caseId === caseId &&
    programSha256 === textSha256(request.source) &&
    verificationSha256 === (request.verification && textSha256(request.verification))
  );
}

const originalReplayStops = {
  failedReplayOutputChanged: "На сбойном снимке прежний парсер дал другой результат",
  failedReplayVerificationChanged: "На сбойном снимке изменился результат прежнего верификатора",
  healthyReplayFailed: "Прежний парсер завершился с ошибкой на контрольном снимке",
  healthyReplayOutputChanged:
    "На контрольном снимке прежний парсер не повторил сохранённый результат",
  healthyReplayVerificationChanged:
    "На контрольном снимке изменился результат прежнего верификатора",
  selectionReplayOutputChanged:
    "Прежний парсер не повторил результат, утверждённый при выборе версии",
};
const replacementStops = {
  healthyReplacementFailed: "Новый парсер завершился с ошибкой на контрольном снимке",
  healthyOutputChanged: "Новый парсер изменил результат на контрольном снимке",
  healthyVerificationChanged: "Изменились доказательства верификатора на контрольном снимке",
  replacementExecutionFailed: "Новый парсер завершился с ошибкой на сбойном снимке",
  replacementUnproven: "Не удалось подтвердить данные замены по сохранённым снимкам",
  editionIntervalChanged:
    "Результат замены не соответствует выбранному году фестиваля или его датам",
  selectionRefused: "Правила выбора версии не допускают эту замену",
  factsNotOnPage: "На сохранённой странице нет этих данных, решение за администратором",
};

function blockedRepair(request, { reason, noReply, replay, failure, detail }) {
  const result = { status: "blocked", reason, ...(matches(detail, line) && { detail }) };
  if (noReply === true) return { ...result, noReply: true };
  if (replay === undefined) return result;
  const {
    eventId,
    caseId,
    festivalSlug,
    editionYear,
    previousRevision,
    revision,
    originalFailure,
    programSha256,
    verificationSha256,
  } = replay;
  if (
    !matchesSubmission(request, replay) ||
    request.event.eventId !== eventId ||
    !matches(festivalSlug, identifier) ||
    !Number.isInteger(editionYear) ||
    editionYear < 1900 ||
    editionYear > 9999 ||
    !Number.isSafeInteger(previousRevision) ||
    previousRevision < 1 ||
    !Number.isSafeInteger(revision) ||
    revision <= previousRevision ||
    !matches(originalFailure, reasonCode) ||
    (failure !== undefined && !matches(failure, reasonCode))
  )
    throw new Error("Invalid program repair diagnostic");
  const original = Object.hasOwn(originalReplayStops, reason);
  if (!original && !Object.hasOwn(replacementStops, reason)) return result;
  const cause = original ? originalReplayStops[reason] : replacementStops[reason];
  const note = failure ?? result.detail;
  const subject = verificationSha256 ? "парсер и верификатор" : "только парсер";
  const fault =
    originalFailure === "resourceLimit"
      ? "исчерпан лимит ресурсов (resourceLimit)"
      : originalFailure;
  const terminalMessage =
    `${festivalSlug} ${editionYear}. Исходный сбой версии ${previousRevision} — ${fault}. ` +
    `Замена (${subject}, ${previousRevision} → ${revision}) не применена. ` +
    `${cause}${note ? " (" + note + ")" : ""}. ` +
    (original ? "Замену не проверяли. " : "") +
    `Случай ${caseId}. Время следующей попытки не менялось.`;
  return {
    ...result,
    replay: {
      eventId,
      caseId,
      festivalSlug,
      editionYear,
      previousRevision,
      revision,
      originalFailure,
      programSha256,
      ...(verificationSha256 && { verificationSha256 }),
    },
    ...(failure && { failure }),
    terminalMessage,
  };
}

export function executeProgramRepair(
  command,
  args,
  request,
  launch,
  blockedExit = 0,
  timeout = REPAIR_CLIENT_MS,
) {
  if (!validProgramRepairRequest(request)) throw new Error("Invalid program repair request");
  const { status, body } = runReviewProcess(
    command,
    args,
    request,
    launch,
    blockedExit,
    request.operation === inspectProgramRepair ? REPAIR_RESPONSE_BYTES : 10 * 1024 * 1024,
    timeout,
  );
  if (status === blockedExit && body?.status === "blocked" && matches(body.reason, reasonCode))
    return blockedRepair(request, body);
  if (status !== 0) throw new Error("Unexpected program repair response");
  if (
    request.operation === inspectProgramRepair &&
    ["ready", "readyChain", "readyFollow", "readyDocuments"].includes(body?.status)
  )
    return repairInspection(body, request.event);
  if (
    body?.status === "applied" &&
    body.eventId === request.event.eventId &&
    matches(body.caseId, identifier) &&
    (body.verificationSha256 === undefined || matches(body.verificationSha256, digest)) &&
    (request.operation !== applyProgramRepair || matchesSubmission(request, body)) &&
    matches(body.auditId, identifier) &&
    matches(body.programSha256, digest) &&
    Number.isSafeInteger(body.revision) &&
    body.revision > 0 &&
    Number.isSafeInteger(body.generation) &&
    body.generation > 0 &&
    matches(body.terminalMessage, line)
  )
    return {
      status: "applied",
      caseId: body.caseId,
      eventId: body.eventId,
      auditId: body.auditId,
      revision: body.revision,
      generation: body.generation,
      programSha256: body.programSha256,
      ...(body.verificationSha256 && { verificationSha256: body.verificationSha256 }),
      terminalMessage: body.terminalMessage,
      ...(request.operation === inspectProgramRepair && { noReply: true }),
    };
  throw new Error("Unexpected program repair response");
}

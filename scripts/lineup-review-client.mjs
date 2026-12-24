#!/usr/bin/node
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  approveCandidateOperation,
  approveDateOperation,
  approveRosterOperation,
  approveCampingOperation,
  approveFactsOperation,
  executeDateRequest,
  holdCandidateOperation,
  inspectCandidateOperation,
  inspectDateOperation,
  validDateRequest,
} from "./date-review-command.mjs";
import {
  approveOperation,
  executeLineupRequest,
  inspectOperation,
  sshCommand,
  validLineupRequest,
} from "./lineup-review-command.mjs";
import {
  readRepairReplacement,
  removeRepairOriginals,
  saveRepairCase,
  saveRevisionCase,
} from "./program-repair-cases.mjs";
import {
  applyProgramRepair,
  executeProgramRepair,
  inspectProgramRepair,
} from "./program-repair-command.mjs";
import {
  applyProgramRevision,
  executeProgramRevision,
  inspectProgramRevision,
} from "./program-revision-command.mjs";
import {
  readReviewClientConfig,
  reviewSshArgs,
  validReviewClientConfig,
} from "./recipe-review-io.mjs";

const configPath = "/etc/loud-weekend/lineup-review.json";
const account = "festival-radar-lineup";

export function runLineupClient(args, config, launch) {
  const [action, eventId, sourceId, attemptId, candidateId, proofSha256] = args;
  const event = {
    kind: "recipe",
    profile: "lineup",
    notice: "review",
    eventId,
    sourceId,
    attemptId,
    candidateId,
  };
  const request =
    action === "approve"
      ? { operation: approveOperation, event, proofSha256 }
      : { operation: inspectOperation, event };
  if (
    (action !== "inspect" && action !== "approve") ||
    args.length !== (action === "inspect" ? 5 : 6) ||
    !validLineupRequest(request)
  )
    throw new Error("Invalid lineup review command");
  if (!validReviewClientConfig(config, account))
    throw new Error("Invalid lineup review configuration");
  return executeLineupRequest("/usr/bin/ssh", reviewSshArgs(config, sshCommand), request, launch);
}

export async function runProgramRepairClient(args, config, launch, root) {
  const [action, eventId, sourceId, attemptId, failureAuditId, caseId] = args;
  const inspection = action === "repair-inspect" && args.length === 5;
  const paired = args.length === 7 && args[6] === "--pair";
  const submission = action === "repair-apply" && (args.length === 6 || paired);
  if ((!inspection && !submission) || !validReviewClientConfig(config, account))
    throw new Error("Invalid program repair command");
  const event = {
    kind: "recipe",
    profile: "program-repair",
    notice: "parser_error",
    eventId,
    sourceId,
    attemptId,
    failureAuditId,
  };
  const request = inspection
    ? { operation: inspectProgramRepair, event }
    : {
        operation: applyProgramRepair,
        event,
        caseId,
        source: await readRepairReplacement(eventId, root),
        ...(paired && { verification: await readRepairReplacement(eventId, root, true) }),
      };
  const result = executeProgramRepair(
    "/usr/bin/ssh",
    reviewSshArgs(config, sshCommand),
    request,
    launch,
  );
  if (
    result.status === "ready" ||
    result.status === "readyChain" ||
    result.status === "readyDocuments" ||
    result.status === "readyFollow"
  )
    return saveRepairCase(result, root);
  if (result.status === "applied")
    await removeRepairOriginals(eventId, root).catch(() => undefined);
  return result;
}

function revisionEvent(kind, ids) {
  const [eventId, sourceId, attemptId, subject] = ids;
  if (kind === "repair")
    return {
      kind: "recipe",
      profile: "program-repair",
      notice: "parser_error",
      eventId,
      sourceId,
      attemptId,
      failureAuditId: subject,
    };
  const [, , , candidateId, editionId, captureId, generation, manifestSha256] = ids;
  return {
    kind: "recipe",
    profile: "candidate",
    ...(kind !== "candidate" && { decision: kind }),
    notice: "review",
    eventId,
    sourceId,
    attemptId,
    candidateId,
    editionId,
    captureId,
    generation: Number(generation),
    manifestSha256,
  };
}

/** Correct the stored parser behind one observation. The kind selects the event and its IDs. */
export async function runProgramRevisionClient(args, config, launch, root) {
  const [action, kind, ...rest] = args;
  const count = kind === "repair" ? 4 : 8;
  const ids = rest.slice(0, count);
  const [caseSha256, pair, ...extra] = rest.slice(count);
  const inspection = action === "revise-inspect" && caseSha256 === undefined;
  const submission =
    action === "revise-apply" && caseSha256 && [undefined, "--pair"].includes(pair);
  if (
    ids.length !== count ||
    extra.length ||
    (!inspection && !submission) ||
    !validReviewClientConfig(config, account)
  )
    throw new Error("Invalid program revision command");
  const event = revisionEvent(kind, ids);
  const request = inspection
    ? { operation: inspectProgramRevision, event }
    : {
        operation: applyProgramRevision,
        event,
        caseSha256,
        source: await readRepairReplacement(event.eventId, root),
        ...(pair && { verification: await readRepairReplacement(event.eventId, root, true) }),
      };
  const result = executeProgramRevision(
    "/usr/bin/ssh",
    reviewSshArgs(config, sshCommand),
    request,
    launch,
  );
  return result.status === "readyRevision" ? saveRevisionCase(result, root) : result;
}

/** @returns {any} The checked reply; its fields depend on the command. */
export function runDateReviewClient(args, config, launch) {
  const [
    action,
    eventId,
    sourceId,
    attemptId,
    candidateId,
    editionId,
    captureId,
    rawGeneration,
    manifestSha256,
    decisionSha256,
    decision,
  ] = args;
  const admissionWarning = [
    "candidate-admission-warning-inspect",
    "candidate-admission-warning-hold",
  ].includes(action);
  const completeHold =
    action === "candidate-complete-inspect" || action === "candidate-complete-hold";
  const warning =
    admissionWarning ||
    action === "candidate-warning-inspect" ||
    action === "candidate-warning-hold";
  const pageRoster =
    action === "candidate-page-roster-inspect" || action === "candidate-page-roster-approve";
  const roster =
    pageRoster || action === "candidate-roster-inspect" || action === "candidate-roster-approve";
  const camping = action === "candidate-camping-inspect" || action === "candidate-camping-approve";
  const facts = action === "candidate-facts-inspect" || action === "candidate-facts-approve";
  const candidate =
    completeHold ||
    camping ||
    facts ||
    roster ||
    warning ||
    action === "candidate-inspect" ||
    action === "candidate-approve";
  const event = {
    kind: "recipe",
    profile: candidate ? "candidate" : "dates",
    ...(warning && { decision: admissionWarning ? "admissionWarningHold" : "warningHold" }),
    ...(completeHold && { decision: "completeCandidateHold" }),
    ...(roster && { decision: pageRoster ? "pageRosterAdditions" : "rosterAdditions" }),
    ...(camping && { decision: "camping" }),
    ...(facts && { decision: "editionFacts" }),
    notice: "review",
    eventId,
    sourceId,
    attemptId,
    candidateId,
    editionId,
    captureId,
    generation: Number(rawGeneration),
    manifestSha256,
  };
  const inspection =
    [
      "dates-inspect",
      "candidate-inspect",
      "candidate-roster-inspect",
      "candidate-page-roster-inspect",
      "candidate-camping-inspect",
      "candidate-facts-inspect",
      "candidate-warning-inspect",
      "candidate-complete-inspect",
      "candidate-admission-warning-inspect",
    ].includes(action) && args.length === 9;
  const hold =
    [
      "candidate-warning-hold",
      "candidate-admission-warning-hold",
      "candidate-complete-hold",
    ].includes(action) && args.length === 10;
  const scopedApproval =
    [
      "candidate-roster-approve",
      "candidate-page-roster-approve",
      "candidate-camping-approve",
      "candidate-facts-approve",
    ].includes(action) && args.length === 10;
  const approval =
    ["dates-approve", "candidate-approve"].includes(action) &&
    args.length === 11 &&
    (candidate
      ? decision === "confirm-date-correction"
      : ["confirm-date-correction", "approve-date-fill"].includes(decision));
  const request = inspection
    ? { operation: candidate ? inspectCandidateOperation : inspectDateOperation, event }
    : hold
      ? { operation: holdCandidateOperation, event, decisionSha256 }
      : scopedApproval
        ? {
            operation: camping
              ? approveCampingOperation
              : facts
                ? approveFactsOperation
                : approveRosterOperation,
            event,
            decisionSha256,
          }
        : {
            operation: candidate ? approveCandidateOperation : approveDateOperation,
            event,
            decisionSha256,
            confirmDateCorrection: decision === "confirm-date-correction",
          };
  if (
    (!inspection && !approval && !hold && !scopedApproval) ||
    !/^[1-9]\d*$/.test(rawGeneration) ||
    !validDateRequest(request) ||
    !validReviewClientConfig(config, account)
  )
    throw new Error("Invalid date review command");
  return executeDateRequest("/usr/bin/ssh", reviewSshArgs(config, sshCommand), request, launch);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const repair = args[0] === "repair-inspect" || args[0] === "repair-apply";
  const dates = [
    "dates-inspect",
    "dates-approve",
    "candidate-inspect",
    "candidate-approve",
    "candidate-roster-inspect",
    "candidate-page-roster-inspect",
    "candidate-roster-approve",
    "candidate-page-roster-approve",
    "candidate-camping-inspect",
    "candidate-camping-approve",
    "candidate-facts-inspect",
    "candidate-facts-approve",
    "candidate-warning-inspect",
    "candidate-warning-hold",
    "candidate-complete-inspect",
    "candidate-complete-hold",
    "candidate-admission-warning-inspect",
    "candidate-admission-warning-hold",
  ].includes(args[0]);
  const revision = args[0] === "revise-inspect" || args[0] === "revise-apply";
  const tool = repair || revision ? "programRepair" : dates ? "dateReview" : "lineup";
  let config;
  try {
    config = await readReviewClientConfig(configPath, account);
  } catch {
    const reason = tool + "ToolNotConfigured";
    console.log(JSON.stringify({ status: "blocked", reason }));
    process.exitCode = 1;
  }
  if (config) {
    try {
      const result = revision
        ? await runProgramRevisionClient(args, config)
        : repair
          ? await runProgramRepairClient(args, config)
          : dates
            ? runDateReviewClient(args, config)
            : runLineupClient(args, config);
      console.log(JSON.stringify(result));
    } catch {
      const reason = tool + "ToolUnavailable";
      console.log(JSON.stringify({ status: "blocked", reason }));
      process.exitCode = 1;
    }
  }
}

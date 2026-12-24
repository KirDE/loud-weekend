import { isDeepStrictEqual } from "node:util";
import type { Prisma, PrismaClient } from "@prisma/client";
import { z } from "zod";
import { artistOrthographyKey } from "../../catalog/artist-orthography.ts";
import { candidateFactsShape } from "../candidate-facts.ts";
import { diffFestival } from "../diff.ts";
import { programCandidateField } from "../recipe-program/candidate-result.ts";
import {
  boundCapturedProgramResult,
  type RecipeProgramResult,
} from "../recipe-program/protocol.ts";
import { revisedAuthority } from "../recipe-program/revision-case.ts";
import { readActiveStoredRecipe } from "./active-recipe.ts";
import { readProgramCaptureEvidence } from "./capture-store.ts";
import { sha256Text } from "./capture.ts";
import { readRecipeCatalogueContext, RecipeCatalogueContextError } from "./catalogue-context.ts";
import {
  diffRecipeDrafts,
  loadStoredRecipeDraft,
  RecipeNotApplicableError,
  runProgramDraft,
  type Captures,
  type PreviewCaptures,
} from "./drafts.ts";
import { jsonDigest } from "./json-digest.ts";
import { planProgramCandidate, programReviewPolicy } from "./program-candidate-plan.ts";
import { validNativeProgramCount } from "./program-captures.ts";
import { programReviewPreview } from "./program-review-preview.ts";
import {
  approvedVerification,
  draftVerificationSha256,
  matchesProgramDocumentAuthority,
  programCatalogueVersion,
  readProgramSelectionSource,
  type StoredProgramDraft,
} from "./program-selection.ts";
import { RecipeReplayError } from "./replay.ts";
import { inReviewSnapshot } from "./review-preflight.ts";
import { recipeBinding, recipeEntryFetchUrl } from "./schema.ts";

const candidateFacts = z.object({
  ...candidateFactsShape,
  warnings: z.array(z.string().max(2000)).max(80),
});
type CandidateFacts = z.infer<typeof candidateFacts>;
type ProgramRun = Awaited<ReturnType<typeof runPair>>;

/** Compare two stored revisions of one source on the same captures. Reads only. */
export async function compareRecipeDrafts(
  db: PrismaClient,
  {
    sourceId,
    actorId,
    revisions,
    input,
  }: {
    sourceId: string;
    actorId: string;
    revisions: { before: number; after: number };
    input: PreviewCaptures | { mode: "retained"; captureId: string };
  },
) {
  const first = await loadStoredRecipeDraft(db, { sourceId, revision: revisions.before });
  const second = await loadStoredRecipeDraft(db, { sourceId, revision: revisions.after });
  if (first.kind !== "program" || second.kind !== "program") {
    if (first.kind !== second.kind)
      throw new RecipeNotApplicableError("Compare two executable or two declarative revisions");
    if (input.mode === "retained")
      throw new RecipeNotApplicableError("A retained capture compares executable revisions only");
    return diffRecipeDrafts(db, sourceId, revisions, input);
  }

  const pages =
    input.mode === "retained"
      ? await readRetainedCapture(db, sourceId, { id: input.captureId, actorId })
      : input;
  const run = (draft: StoredProgramDraft, side: "before" | "after") =>
    pages.mode === "retained"
      ? runRetainedPair(draft, pages)
      : runPair(draft, pages.mode === "shared" ? pages.captures : pages[side]);
  const before = await run(first, "before");
  const after = await run(second, "after");
  return {
    captureMode: input.mode,
    ...(pages.mode === "retained" && {
      capture: {
        id: pages.id,
        manifestSha256: pages.manifestSha256,
        expiresAt: pages.expiresAt.toISOString(),
      },
      decision: await planRuns(db, sourceId, pages.captures, before, after),
    }),
    before: describeRun(before),
    after: describeRun(after),
    difference: {
      parser: first.programSha256 !== second.programSha256,
      verifier:
        first.recipe.verification !== second.recipe.verification ||
        first.recipe.verificationExecution !== second.recipe.verificationExecution,
      binding: recipeBinding
        .keyof()
        .options.filter((key) => !isDeepStrictEqual(first.binding[key], second.binding[key])),
      facts:
        before.candidate && after.candidate
          ? compareFacts(before.candidate, after.candidate)
          : null,
    },
  };
}

async function readRetainedCapture(
  db: PrismaClient,
  sourceId: string,
  key: { id: string; actorId: string },
) {
  const capture = await inReviewSnapshot(db, (tx) =>
    readProgramCaptureEvidence(tx, key, new Date().toISOString()),
  );
  if (capture.status === "unavailable")
    throw new RecipeNotApplicableError(
      capture.reason === "expired"
        ? "The retained capture has expired"
        : "No retained worker capture has this ID",
    );
  if (capture.status !== "verified")
    throw new RecipeNotApplicableError("The retained capture has no valid program evidence");
  if (capture.attempt.sourceId !== sourceId)
    throw new RecipeNotApplicableError("The retained capture belongs to another source");
  return { ...capture, mode: "retained" as const, id: key.id };
}

async function runPair(draft: StoredProgramDraft, captures: Captures) {
  const { result, verification, chainProof } = await runProgramDraft(draft, captures);
  // The worker reports an oversized result as a failure, so the comparison does too.
  const bounded = boundCapturedProgramResult(result, verification);
  const { data: candidate } =
    bounded.result.status === "parsed"
      ? candidateFacts.safeParse(bounded.result.value.candidate)
      : { data: undefined };
  return { draft, chainProof, candidate, ...bounded };
}

/** Both pairs must read exactly the captured documents, from the addresses that the worker requested. */
async function runRetainedPair(
  draft: StoredProgramDraft,
  { captures, draft: recorded }: Awaited<ReturnType<typeof readRetainedCapture>>,
) {
  const differs = "A compared revision reads other documents than the retained capture";
  const requested = recipeEntryFetchUrl(recipeBinding.parse(recorded.binding));
  if (
    recipeEntryFetchUrl(draft.binding) !== requested ||
    !validNativeProgramCount(draft.binding, captures.length)
  )
    throw new RecipeNotApplicableError(differs);
  try {
    return await runPair(draft, captures);
  } catch (error) {
    if (!(error instanceof RecipeReplayError)) throw error;
    throw new RecipeNotApplicableError(differs, { cause: error });
  }
}

// A result can quote the page. Return only its digest and the typed facts.
const digest = (result: RecipeProgramResult) =>
  result.status === "failed"
    ? result
    : { status: result.status, outputSha256: jsonDigest(result.value) };
const verdict = z.string().regex(/^[A-Za-z]{1,40}$/);

function describeRun({ draft, result, verification, candidate }: ProgramRun) {
  const { revision, programSha256, recipe } = draft;
  return {
    revision,
    programSha256,
    ...(recipe.verification && { verificationSha256: sha256Text(recipe.verification) }),
    result: digest(result),
    ...(verification && {
      verification: {
        ...digest(verification),
        ...(verification.status === "parsed" && {
          verdict: verdict.safeParse(verification.value.status).data,
        }),
      },
    }),
    candidate: candidate ?? null,
  };
}

function compareFacts(before: CandidateFacts, after: CandidateFacts) {
  const { headliners = [], lineup = [] } = before;
  const changes = diffFestival(
    { headliners, lineup },
    { headliners: after.headliners ?? [], lineup: after.lineup ?? [] },
  );
  const order = (names: string[] = []) => [...new Set(names.map(artistOrthographyKey))];
  const compareNames = (field: "headliners" | "lineup") => {
    const own = changes.filter((change) => change.field === field);
    return {
      added: own.flatMap((change) => change.after ?? []),
      removed: own.flatMap((change) => change.before ?? []),
      onlyOrder: !own.length && !isDeepStrictEqual(order(before[field]), order(after[field])),
    };
  };
  const names = { headliners: compareNames("headliners"), lineup: compareNames("lineup") };
  const state = (field: z.infer<typeof programCandidateField>) => {
    if (after[field] === undefined) return before[field] === undefined ? "absent" : "onlyBefore";
    if (before[field] === undefined) return "onlyAfter";
    if (field !== "headliners" && field !== "lineup")
      return before[field] === after[field] ? "same" : "changed";
    const { added, removed, onlyOrder } = names[field];
    return added.length || removed.length || onlyOrder ? "changed" : "same";
  };
  const missing = (from: string[], other: string[]) => from.filter((item) => !other.includes(item));
  return {
    fields: Object.fromEntries(programCandidateField.options.map((field) => [field, state(field)])),
    names,
    warnings: {
      added: missing(after.warnings, before.warnings),
      removed: missing(before.warnings, after.warnings),
    },
  };
}

const blocked = (reason: string) => ({ status: "blocked" as const, reason });
type ActiveRecipe = Awaited<ReturnType<typeof readActiveStoredRecipe>>;

/** Say what ingestion would do with each result in the current catalogue, under the approved scope. */
async function planRuns(
  db: PrismaClient,
  sourceId: string,
  captures: Captures,
  before: ProgramRun,
  after: ProgramRun,
) {
  try {
    return await inReviewSnapshot(db, async (tx) => {
      const active = await readActiveStoredRecipe(tx, sourceId, "preview");
      return {
        before: await planRun(tx, sourceId, active, captures, before),
        after: await planRun(tx, sourceId, active, captures, after),
      };
    });
  } catch (error) {
    if (!(
      error instanceof RecipeNotApplicableError || error instanceof RecipeCatalogueContextError
    ))
      throw error;
    return { before: blocked("selectionChanged"), after: blocked("selectionChanged") };
  }
}

async function planRun(
  tx: Prisma.TransactionClient,
  sourceId: string,
  active: ActiveRecipe,
  captures: Captures,
  { draft, result, verification, chainProof }: ProgramRun,
) {
  if (result.status === "failed") return blocked(result.reason);
  if (active?.kind !== "program" || !("profile" in active.programAuthority))
    return blocked("unsupportedScope");
  const approved = active.programAuthority;
  // An unselected pair gets the scope that a prepared revision would get.
  const authority =
    draft.revision === active.revision
      ? approved
      : revisedAuthority({ authority: approved }, draft);
  const version = programCatalogueVersion(authority);
  if (
    version === 3 ||
    approvedVerification(authority)?.sha256 !== draftVerificationSha256(draft) ||
    !matchesProgramDocumentAuthority(draft, authority) ||
    !(await readProgramSelectionSource(tx, sourceId, draft))
  )
    return blocked("unsupportedScope");
  const baseline = await readRecipeCatalogueContext(tx, draft.editionId, version);
  const read = programReviewPreview(
    draft,
    captures,
    result,
    authority,
    baseline,
    verification,
    chainProof,
  );
  if (read.status === "blocked") return read;
  if (!read.programCandidate) return blocked("unsupportedScope");
  const policy = programReviewPolicy(
    authority.evidenceAuthority.storedVerification,
    baseline,
    read.programCandidate,
    read,
  );
  const plan = await planProgramCandidate(
    tx,
    baseline,
    read.programCandidate,
    policy.programCandidatePolicy ?? policy.programReviewOnly,
    undefined,
    policy,
  );
  if (plan.status === "blocked") return plan;
  const { publishable, changes, reviewReasons } = plan.result;
  const status = publishable ? "publishable" : reviewReasons.length ? "review" : "unchanged";
  return { status, changes, reviewReasons };
}

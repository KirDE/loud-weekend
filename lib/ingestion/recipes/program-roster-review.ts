import { PROGRAM_TRANSACTION_MS } from "../program-budgets.ts";
import { isDeepStrictEqual } from "node:util";
import { OPERATOR_ID } from "../../admin-operator-identity.ts";
import { Prisma, type PrismaClient } from "@prisma/client";
import {
  createReviewedLineupArtists,
  publishReviewedRosterAdditions,
} from "../../catalog/publication.ts";
import { publicPage } from "../../public-page.ts";
import { fingerprint } from "../agent-contract.ts";
import { pageRosterEffects } from "../import-event-transport.mjs";
import { jsonDigest } from "./json-digest.ts";
import { MAX_EVIDENCE_EXCERPT } from "../repository.ts";
import {
  queueRecipeImportEvent,
  readProgramCandidateEvent,
  type ProgramCandidateReviewEvent,
} from "./import-event.ts";
import {
  completeCandidateHoldDigest,
  readProgramDiagnosticAcknowledgement,
} from "./program-candidate-acknowledgement.ts";
import { lockRecipeReviewAdministrator } from "./review-preflight.ts";
import { readWarningHold } from "./program-candidate-receipt.ts";
import { planProgramCandidate } from "./program-candidate-plan.ts";
import {
  approvalSource,
  lockCompletedProgramEvent,
  lockProgramReviewEvent,
} from "./program-candidate-event.ts";
import { planProgramRosterAdditions } from "./program-roster-plan.ts";
import {
  programCandidateApprovalAction,
  recipeReviewPublicationKey,
  recordRecipeApproval,
} from "./review-receipt.ts";
import { within } from "../../transaction-bridge.ts";

const blocked = <Reason extends string>(reason: Reason) => ({ status: "blocked" as const, reason });

type Match = Extract<
  Awaited<ReturnType<typeof lockCompletedProgramEvent>>,
  { status: "locked" }
>["match"];

async function lockRosterPlan(
  tx: Prisma.TransactionClient,
  match: Match,
  completedAt: string,
  pageSequence: boolean,
) {
  const { baseline, programCandidate, candidateId } = match;
  if (
    !(pageSequence ? match.programReviewPageSequenceRoster : match.programReviewRosterAdditions) ||
    match.programDiagnostic ||
    !programCandidate ||
    (baseline.version !== 4 && baseline.version !== 5) ||
    programCandidate.fetchedAt > completedAt ||
    completedAt > match.checkedAt
  )
    return blocked("candidateDecisionUnproven");
  const plan = await planProgramCandidate(
    await within(tx),
    baseline,
    programCandidate,
    match.programCandidatePolicy ?? true,
    undefined,
    match,
  );
  if (plan.status !== "planned") return plan;

  const pending = await tx.ingestionCandidate.findUniqueOrThrow({
    where: { id: candidateId },
    select: {
      normalized: true,
      warnings: true,
      diffs: { select: { field: true, beforeValue: true, afterValue: true, reviewRequired: true } },
    },
  });
  const expectedDiffs = plan.result.changes.map(({ field, before, after, reviewRequired }) =>
    JSON.stringify([field, before ?? null, after ?? null, reviewRequired]),
  );
  const storedDiffs = pending.diffs.map(({ field, beforeValue, afterValue, reviewRequired }) =>
    JSON.stringify([field, beforeValue, afterValue, reviewRequired]),
  );
  const { candidate } = plan.result;
  if (
    (!pageSequence && plan.announcementDecision === "held") ||
    jsonDigest(JSON.parse(JSON.stringify(pending.normalized))) !==
      jsonDigest(JSON.parse(JSON.stringify(candidate))) ||
    !isDeepStrictEqual(expectedDiffs.sort(), storedDiffs.sort())
  )
    // The pages are sealed, so another plan means another catalogue.
    return blocked("catalogueChanged");
  const roster = await planProgramRosterAdditions(await within(tx), baseline, plan, pageSequence);
  if (roster.status !== "planned") return roster;

  const pageEvidence = pageSequence ? candidate.evidence : undefined;
  if (pageEvidence) {
    const rows = await tx.ingestionEvidence.findMany({
      where: { candidateId },
      select: {
        field: true,
        sourceUrl: true,
        observedAt: true,
        adapter: true,
        contentHash: true,
        excerpt: true,
        observedValue: true,
      },
    });
    const expected = pageEvidence.map((item) =>
      fingerprint({
        ...item,
        excerpt: item.excerpt?.slice(0, MAX_EVIDENCE_EXCERPT),
        observedValue: candidate[item.field] ?? null,
      }),
    );
    const stored = rows.map(fingerprint);
    if (
      pageEvidence.some(({ observedAt }) => observedAt > completedAt) ||
      !isDeepStrictEqual(pending.warnings, candidate.warnings) ||
      !isDeepStrictEqual(expected.sort(), stored.sort())
    )
      return blocked("candidateDecisionUnproven");
  }
  const { additions } = roster;
  return { status: "planned" as const, baseline, programCandidate, plan, additions, pageEvidence };
}

export async function reviewProgramRosterEvent(
  db: PrismaClient,
  {
    actorId,
    event,
    decisionSha256,
  }: {
    actorId: string;
    event: ProgramCandidateReviewEvent;
    decisionSha256?: string;
  },
) {
  const pageSequence = event.decision === "pageRosterAdditions";
  if (!pageSequence && event.decision !== "rosterAdditions") return blocked("eventMismatch");
  const { candidateId, captureId, manifestSha256 } = event;
  return db.$transaction(
    async (tx) => {
      const locked = await lockProgramReviewEvent(tx, actorId, event, decisionSha256);
      if (locked.status !== "locked") return locked;
      const { match, completedAt } = locked;
      const { attempt, entryUrl } = match;
      const decision = await lockRosterPlan(tx, match, completedAt, pageSequence);
      if (decision.status !== "planned") return decision;
      const { baseline, programCandidate, plan, additions, pageEvidence } = decision;

      const effects = pageSequence
        ? pageRosterEffects(additions.some(({ artists }) => artists.some(({ id }) => id === null)))
        : undefined;
      const intent = {
        captureId,
        manifestSha256,
        decisionSha256: jsonDigest({
          event,
          completedAt,
          baseline,
          result: plan.result,
          additions,
          ...(effects && { effects }),
        }),
      };
      if (decisionSha256 === undefined) {
        return {
          status: "ready" as const,
          intent,
          additions,
          ...(pageEvidence && { pageEvidence, effects }),
          requiresRosterApproval: true as const,
          binding: {
            editionId: attempt.editionId,
            editionYear: baseline.year,
            festivalSlug: match.festivalSlug,
            revision: attempt.revision,
            generation: attempt.generation,
          },
          interval: { startDate: baseline.startDate, endDate: baseline.endDate },
        };
      }
      if (intent.decisionSha256 !== decisionSha256) return blocked("intentMismatch");

      const createdArtists = [];
      for (const { field, artists, evidence, creationEvidence } of additions) {
        const names = artists.filter(({ id }) => id === null).map(({ name }) => name);
        if (!names.length) continue;
        if (!pageSequence && (field !== "lineup" || additions.length !== 1 || !creationEvidence))
          return blocked("candidateDecisionUnproven");
        const created = await createReviewedLineupArtists(
          await within(tx),
          names,
          evidence.observedAt,
        );
        createdArtists.push(...created.artists.map(({ id, name }) => ({ id, name })));
      }
      const ids = new Map(createdArtists.map(({ name, id }) => [name, id]));
      const applied = additions.map(({ field, artists, evidence }) => ({
        field,
        evidence,
        artists: artists.map(({ id, name, billingText }) => {
          const resolved = id ?? ids.get(name);
          if (!resolved) throw new Error("Missing reviewed artist creation");
          return { id: resolved, name, ...(billingText !== undefined && { billingText }) };
        }),
      }));
      if (createdArtists.length) {
        // Any disagreement after creation must abort the serializable transaction.
        const current = await planProgramCandidate(
          await within(tx),
          baseline,
          programCandidate,
          pageSequence ? true : match.programCandidatePolicy,
          undefined,
          match,
        );
        if (
          current.status !== "planned" ||
          !isDeepStrictEqual(current.result, plan.result) ||
          !isDeepStrictEqual(
            await planProgramRosterAdditions(await within(tx), baseline, current, pageSequence),
            { status: "planned", additions: applied },
          )
        )
          throw new Error("Reviewed roster changed during artist creation");
      }
      const mapping = createdArtists.length ? { createdArtists } : {};
      const roster = applied.map(({ field, artists }) => ({
        field,
        artistIds: artists.map(({ id }) => id),
      }));
      const group = (field: "headliners" | "lineup") => {
        const match = applied.find((entry) => entry.field === field);
        return (
          match && {
            artistIds: match.artists.map(({ id }) => id),
            lineupSource: {
              url: publicPage(match.evidence.sourceUrl) ?? publicPage(entryUrl),
              observedAt: match.evidence.observedAt,
            },
          }
        );
      };
      const publication = await publishReviewedRosterAdditions(
        await within(tx),
        {
          sourceId: recipeReviewPublicationKey(candidateId),
          editionId: attempt.editionId,
          editionYear: baseline.year,
          festivalSlug: match.festivalSlug,
          headliners: group("headliners"),
          lineup: group("lineup"),
          evidence: {
            intent,
            event,
            additions,
            ...(pageEvidence && { pageEvidence, effects }),
            ...mapping,
          },
        },
        { advanceSourceClock: true },
      );
      if (!publication) throw new Error("Missing reviewed roster publication");
      const approval = await recordRecipeApproval(await within(tx), {
        actorId,
        candidateId,
        checkedAt: match.checkedAt,
        action: programCandidateApprovalAction,
        publicationId: publication.id,
        metadata: {
          intent,
          attemptPinId: attempt.id,
          completedAt,
          eventId: event.eventId,
          roster,
          ...(effects && { effects }),
          ...mapping,
        },
      });
      return { ...approval, ...approvalSource };
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      timeout: PROGRAM_TRANSACTION_MS,
    },
  );
}

const rosterRecoveryAction = "ingestion.recipe.requeue-page-roster";

/** Queue a new decision against a still-current hold without changing its original receipt. */
export async function requeuePageSequenceRoster(
  db: PrismaClient,
  {
    actorId,
    event,
    holdAuditId,
  }: {
    actorId: string;
    event: ProgramCandidateReviewEvent;
    holdAuditId: string;
  },
) {
  if (actorId !== OPERATOR_ID || event.decision !== "completeCandidateHold")
    return blocked("eventMismatch");
  return db.$transaction(
    async (tx) => {
      await lockRecipeReviewAdministrator(await within(tx), actorId);
      const completedAt = await readProgramCandidateEvent(await within(tx), event);
      if (!completedAt) return blocked("eventMismatch");
      const hold = await readWarningHold(await within(tx), { target: event.candidateId });
      if (
        hold.status !== "recorded" ||
        hold.reason !== "unresolvedCandidate" ||
        hold.auditId !== holdAuditId ||
        hold.completedAt !== completedAt ||
        !isDeepStrictEqual(hold.event, event)
      )
        return blocked("decisionConflict");

      const [previous, duplicate] = await tx.adminAuditEntry.findMany({
        where: {
          action: rosterRecoveryAction,
          target: event.candidateId,
          resourceKey: holdAuditId,
          actorId,
        },
        select: { id: true, metadata: true },
        take: 2,
      });
      const metadata = { event, completedAt, planSha256: hold.planSha256 };
      if (previous)
        return !duplicate && fingerprint(previous.metadata) === fingerprint(metadata)
          ? { status: "queued" as const, auditId: previous.id }
          : blocked("decisionConflict");

      const locked = await lockCompletedProgramEvent(tx, actorId, event, completedAt);
      if (locked.status !== "locked") return locked;
      const decision = await lockRosterPlan(tx, locked.match, completedAt, true);
      if (decision.status !== "planned") return decision;
      const diagnostic = await readProgramDiagnosticAcknowledgement(
        await within(tx),
        event,
        decision.baseline.year,
        completedAt,
      );
      if (
        diagnostic?.kind !== "completeCandidate" ||
        diagnostic.planSha256 !== hold.planSha256 ||
        hold.planSha256 !==
          completeCandidateHoldDigest(decision.programCandidate, decision.plan.result, true)
      )
        return blocked("candidateDecisionUnproven");

      const { eventId: _eventId, kind: _kind, ...inputs } = event;
      const dispatch = { ...inputs, decision: "pageRosterAdditions" } as const;
      await queueRecipeImportEvent(await within(tx), dispatch, new Date(completedAt));
      const audit = await tx.adminAuditEntry.create({
        data: {
          actorId,
          actorLabel: "administrator",
          action: rosterRecoveryAction,
          target: event.candidateId,
          resourceKey: holdAuditId,
          metadata,
        },
        select: { id: true },
      });
      return { status: "queued" as const, auditId: audit.id };
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      timeout: PROGRAM_TRANSACTION_MS,
    },
  );
}

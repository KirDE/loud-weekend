import { isDeepStrictEqual } from "node:util";
import type { Prisma } from "@prisma/client";
import { usesNovarockDocuments } from "../adapters/novarock.ts";
import { migrationDigest } from "../recipe-migration-parity.ts";
import { readStoredNovarockTicketEvidence } from "./capture-store.ts";
import type { RecipeCatalogueContext } from "./catalogue-context.ts";
import { lockCompletedRecipeCandidate } from "./review-preflight.ts";

type TicketBaseline = Extract<RecipeCatalogueContext, { version: 4 }>;
type TicketEvidence = Awaited<ReturnType<typeof readStoredNovarockTicketEvidence>>;
const blocked = <T extends string>(reason: T) => ({ status: "blocked" as const, reason });

/** Recompute the decision, rather than accepting a proposed value or proof from the caller. */
export function planNovarockTicketDecision(
  key: {
    candidateId: string;
    captureId: string;
    manifestSha256: string;
    sourceId: string;
    pinId: string;
  },
  baseline: TicketBaseline,
  evidence: TicketEvidence,
  submittedIntent?: unknown,
) {
  const stock = evidence?.observation?.stock;
  const claim = evidence?.observation?.claim;
  if (!evidence || !stock || stock.status === "unproven" || !claim)
    return blocked("ticketEvidenceUnproven");
  const { editionProof } = evidence;
  if (editionProof.entry.year !== baseline.year || editionProof.ticket.year !== baseline.year)
    return blocked("ticketEvidenceUnproven");
  const before = baseline.tickets;
  const after = {
    ticketStatus: stock.status === "available" ? ("AVAILABLE" as const) : ("SOLD_OUT" as const),
    ticketsUrl: stock.evidence.url,
  };
  const changedFields = (["ticketStatus", "ticketsUrl"] as const).filter(
    (field) => before[field] !== after[field],
  );
  const intent = {
    action: "recipe.review-novarock-tickets.v1" as const,
    candidateId: key.candidateId,
    captureId: key.captureId,
    manifestSha256: key.manifestSha256,
    sourceId: key.sourceId,
    pinId: key.pinId,
    editionId: baseline.editionId,
    editionYear: baseline.year,
    baselineSha256: migrationDigest(baseline),
    editionProofSha256: migrationDigest(editionProof),
    decisionSha256: migrationDigest({ claim, document: stock.evidence, after, changedFields }),
  };
  if (submittedIntent !== undefined && !isDeepStrictEqual(intent, submittedIntent))
    return blocked("intentMismatch");
  return {
    status: "planned" as const,
    intent,
    before: { ticketStatus: before.ticketStatus, ticketsUrl: before.ticketsUrl },
    after,
    changedFields,
    officialPage: {
      url: stock.evidence.url,
      observedAt: stock.evidence.observedAt,
      excerpt: `${stock.product}; ${stock.offer}; ${stock.status}`,
    },
    document: stock.evidence,
    editionProof,
  };
}

/** Internal read-only plan inside a serializable review transaction; not an approval or receipt. */
export async function lockNovarockTicketPlan(
  tx: Prisma.TransactionClient,
  request: Parameters<typeof lockCompletedRecipeCandidate>[1],
  submittedIntent?: unknown,
) {
  const match = await lockCompletedRecipeCandidate(tx, request);
  if (match.status !== "applicationMatch") return match;
  const { attempt, baseline, checkedAt } = match;
  if (baseline.version !== 4) return blocked("ticketBaselineUnavailable");
  const source = await tx.festivalSource.findUnique({
    where: { id: attempt.sourceId },
    select: {
      festivalSlug: true,
      strategies: true,
      url: true,
      editionYear: true,
      fetchUrl: true,
      followLinkPattern: true,
      enabled: true,
      requestHeaders: true,
    },
  });
  if (
    !source ||
    !source.enabled ||
    source.requestHeaders !== null ||
    !usesNovarockDocuments(source)
  )
    return blocked("ticketSourceNotApplicable");
  const evidence = await readStoredNovarockTicketEvidence(
    tx,
    { id: match.captureId, pinId: attempt.id, manifestSha256: match.manifestSha256 },
    checkedAt,
    source,
  );
  const plan = planNovarockTicketDecision(
    {
      candidateId: match.candidateId,
      captureId: match.captureId,
      manifestSha256: match.manifestSha256,
      sourceId: attempt.sourceId,
      pinId: attempt.id,
    },
    baseline,
    evidence,
    submittedIntent,
  );
  return plan.status === "planned"
    ? { ...plan, checkedAt, festivalSlug: source.festivalSlug }
    : plan;
}

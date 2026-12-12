import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { createProgramAcquirer, createRecipeAcquirer } from "./acquisition.ts";
import { sha256Text } from "./capture.ts";
import {
  loadApplicableRecipeDraft,
  loadApplicableStoredRecipeDraft,
  previewRecipeDraft,
  requireRecipeAdministrator,
} from "./drafts.ts";
import { createNativeRecipeRequest } from "./native-transport.ts";
import { createPostgresRecipeOriginBudget } from "./postgres-origin-budget.ts";
import { matchesProgramRegistration, readProgramSelectionSource } from "./program-selection.ts";
import { recipeCollectionOutcome } from "./replay.ts";

/** Administrator-only diagnostics. The transport limiter is the only mutable dependency. */
export async function inspectRecipeShadow(
  db: PrismaClient,
  { actorId, sourceId, revision }: { actorId: string; sourceId: string; revision: number },
  requestForBinding = createNativeRecipeRequest,
) {
  const { binding, recipe } = await db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      await requireRecipeAdministrator(tx, actorId);
      return loadApplicableRecipeDraft(tx, { sourceId, revision });
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );

  const acquire = createRecipeAcquirer(
    requestForBinding(binding),
    Date.now,
    createPostgresRecipeOriginBudget(db),
  );
  const { replay, failures } = await acquire(binding, recipe);
  return {
    mode: "shadow" as const,
    collection: recipeCollectionOutcome(replay.steps),
    replay,
    failures,
  };
}

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const revision = z.int().positive().max(2147483647);
export const programShadowInput = z.strictObject({
  sourceId: id,
  editionId: id,
  revision,
  registrationAuditId: id,
  sourceSha256: z.hash("sha256"),
  pairSha256: z.hash("sha256"),
  programSha256: z.hash("sha256"),
  selection: z.strictObject({
    generation: z.int().min(0).max(2147483647),
    revision: revision.nullable(),
  }),
});

function officialHost(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.port)
    throw new Error("Invalid official origin");
  return url.hostname.replace(/^www\./, "");
}

function readProgramShadow(
  db: PrismaClient,
  actorId: string,
  pins: z.infer<typeof programShadowInput>,
) {
  return db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      await requireRecipeAdministrator(tx, actorId);
      const { sourceId, editionId, selection } = pins;
      const draft = await loadApplicableStoredRecipeDraft(tx, {
        sourceId,
        revision: pins.revision,
      });
      const { binding } = draft;
      if (
        draft.kind !== "program" ||
        draft.editionId !== editionId ||
        draft.programSha256 !== pins.programSha256 ||
        binding.documentPaths.length !== 1 ||
        binding.entryMaxBytes ||
        binding.entryFetchPath ||
        binding.linkedText ||
        binding.linkedHtml ||
        binding.linkedHtmlChain
      )
        throw new Error("Expected the pinned direct program");
      const source = await readProgramSelectionSource(tx, sourceId, draft);
      if (
        !source ||
        source.scopeKey.sourceSha256 !== pins.sourceSha256 ||
        source.scopeKey.pairSha256 !== pins.pairSha256 ||
        !(await matchesProgramRegistration(tx, sourceId, draft, pins.registrationAuditId))
      )
        throw new Error("Program or registration changed");

      const [{ now }] = await tx.$queryRaw<
        [{ now: Date }]
      >`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
      const status = await tx.festivalSource.findFirst({
        where: {
          id: sourceId,
          deprecatedAt: null,
          leaseOwner: null,
          leaseExpiresAt: null,
          OR: [
            { nextRunAt: { lte: now } },
            { consecutiveFailures: 0, lastError: null, failureStartedAt: null },
          ],
        },
        select: {
          updatedAt: true,
          parserKey: true,
          strategies: true,
          festival: { select: { slug: true, officialUrl: true } },
          recipeActivation: { select: { revision: true, generation: true } },
        },
      });
      if (
        !status?.festival ||
        status.festival.slug !== source.identity.festivalSlug ||
        officialHost(status.festival.officialUrl) !== officialHost(binding.origin) ||
        (status.recipeActivation?.generation ?? 0) !== selection.generation ||
        (status.recipeActivation?.revision ?? null) !== selection.revision
      )
        throw new Error("Source unavailable or selection changed");
      return {
        binding,
        updatedAt: status.updatedAt.getTime(),
        source: { ...source.identity, parserKey: status.parserKey, strategies: status.strategies },
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

/** Local administrator pipe only. Never return the captured document through the HTTP shadow. */
export async function inspectProgramShadow(
  db: PrismaClient,
  actorId: string,
  input: unknown,
  requestForBinding = createNativeRecipeRequest,
) {
  const pins = programShadowInput.parse(input);
  const before = await readProgramShadow(db, actorId, pins);
  const acquire = createProgramAcquirer(
    requestForBinding(before.binding),
    createPostgresRecipeOriginBudget(db),
  );
  const { captures, acquisition, failures } = await acquire(before.binding);
  if (failures.length) return { status: "unavailable" as const, failures };
  const [entry] = captures;
  const [receipt] = acquisition;
  if (
    captures.length !== 1 ||
    acquisition.length !== 1 ||
    entry.format !== "html" ||
    receipt.contentType !== "text/html" ||
    entry.url !== before.source.sourceUrl ||
    !entry.body.trim() ||
    receipt.requestedUrl !== entry.url ||
    receipt.finalUrl !== entry.url ||
    receipt.status !== 200 ||
    receipt.redirects.length
  )
    throw new Error("Expected one direct HTML document");
  const preview = await previewRecipeDraft(
    db,
    { sourceId: pins.sourceId, revision: pins.revision },
    captures,
  );
  const current = await readProgramShadow(db, actorId, pins);
  if (before.updatedAt !== current.updatedAt) throw new Error("Source changed during shadow");
  return {
    status: "captured" as const,
    pins,
    source: before.source,
    contentHash: sha256Text(entry.body),
    captures,
    acquisition,
    preview,
  };
}

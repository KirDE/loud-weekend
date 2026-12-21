import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { programAcquirerFor, createRecipeAcquirer } from "./acquisition.ts";
import { pageLogo } from "../public-page-route.mjs";
import { sha256Text, supportsCaptureFormat, supportsPageFormat } from "./capture.ts";
import {
  loadApplicableRecipeDraft,
  loadApplicableStoredRecipeDraft,
  previewRecipeDraft,
  requireRecipeAdministrator,
} from "./drafts.ts";
import { createNativeRecipeRequest } from "./native-transport.ts";
import { createPostgresRecipeOriginBudget } from "./postgres-origin-budget.ts";
import {
  matchesProgramDocumentAuthority,
  matchesProgramRegistration,
  matchesProgramSourceAuthority,
  programShadowScope,
  readProgramSelectionSource,
} from "./program-selection.ts";
import { recipeEntryFetchUrl } from "./schema.ts";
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
  scope: programShadowScope.optional(),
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

function matchesOfficialHost(officialUrl: string, origin: string, reviewed: boolean) {
  const parent = officialHost(officialUrl);
  const host = officialHost(origin);
  if (host === parent) return true;
  // The registration and current authority audit already pin the exact child URL.
  return reviewed && parent.includes(".") && host.slice(host.indexOf(".") + 1) === parent;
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
        binding.entryMaxBytes ||
        (!pins.scope &&
          (binding.documentPaths.length !== 1 ||
            binding.entryFetchPath ||
            binding.ticketSupplement ||
            binding.pageSequence ||
            binding.linkedText ||
            binding.linkedHtml ||
            binding.linkedHtmlChain))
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
      if (pins.scope) {
        const { authorityAuditId, ...scope } = pins.scope;
        if (
          !draft.recipe.verification ||
          !matchesProgramDocumentAuthority(draft, scope) ||
          !(await matchesProgramSourceAuthority(tx, source, authorityAuditId, {
            ...source.identity,
            ...scope,
          }))
        )
          throw new Error("The current source approval does not cover this program");
      }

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
        !matchesOfficialHost(status.festival.officialUrl, binding.origin, !!pins.scope) ||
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
  const acquire = programAcquirerFor(
    before.binding,
    createPostgresRecipeOriginBudget(db, "program"),
    requestForBinding,
  );
  const { captures, acquisition, failures } = await acquire(before.binding);
  if (failures.length) return { status: "unavailable" as const, failures };
  const [entry] = captures;
  const [receipt] = acquisition;
  if (
    (!pins.scope && captures.length !== 1) ||
    acquisition.length !== captures.length ||
    entry.format !== "html" ||
    (!pins.scope && receipt.contentType !== "text/html") ||
    entry.url !== before.source.sourceUrl ||
    captures.some(({ url, format, body }, index) => {
      const { requestedUrl, finalUrl, status, redirects, contentType } = acquisition[index];
      return (
        !body.trim() ||
        requestedUrl !== (index === 0 ? recipeEntryFetchUrl(before.binding) : url) ||
        finalUrl !== requestedUrl ||
        status !== 200 ||
        redirects.length ||
        !contentType ||
        !(before.binding.pageSequence || before.binding.ticketSupplement
          ? supportsPageFormat(
              contentType,
              format,
              url,
              pageLogo(before.binding.pageSequence?.routes ?? [], url),
            )
          : supportsCaptureFormat(contentType, format))
      );
    })
  )
    throw new Error("Expected direct HTML entry and exactly the approved source documents");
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

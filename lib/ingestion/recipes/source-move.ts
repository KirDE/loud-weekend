import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { mapSource } from "../../sources/repository.ts";
import { RecipeSelectionConflictError } from "./activation.ts";
import { lockRecipeReviewAdministrator } from "./review-preflight.ts";

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const pageUrl = z
  .url()
  .max(2048)
  .refine((value) => {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.port &&
      !url.search &&
      !url.hash &&
      url.href === value
    );
  });

export const moveSourceInput = z
  .strictObject({
    operation: z.literal("moveSource"),
    sourceId: id,
    editionId: id,
    expectedUrl: z.string().max(2048),
    url: pageUrl,
    clearFollowLink: z.literal(true).optional(),
    reason: z
      .string()
      .trim()
      .min(1)
      .max(300)
      .refine((value) => !/\p{Cc}/u.test(value)),
  })
  .refine(({ expectedUrl, url, clearFollowLink }) => clearFollowLink || expectedUrl !== url);

export const sourceMoveAction = "importer.source.url.moved";

/**
 * Follow an official page to its new address. A selected recipe binds the old address, so it must be
 * deselected first. Schedule, retry deadline and failure history stay with the source. A stored page
 * sequence finds its own pages, so the move can also drop the legacy follow pattern.
 */
export async function moveRecipeSource(
  db: PrismaClient,
  value: z.input<typeof moveSourceInput>,
  actorId: string,
) {
  const { sourceId, editionId, expectedUrl, url, clearFollowLink, reason } =
    moveSourceInput.parse(value);
  return db.$transaction(
    async (tx) => {
      await lockRecipeReviewAdministrator(tx, actorId);
      // Same lock order as a native claim: selection, then source.
      const [selection] = await tx.$queryRaw<{ revision: number | null }[]>`
        SELECT revision FROM "ImporterRecipeActivation" WHERE "sourceId" = ${sourceId} FOR UPDATE
      `;
      if (selection?.revision != null)
        throw new RecipeSelectionConflictError("Deselect the recipe before moving its source");
      const previous = await tx.festivalSource.findUnique({
        where: { id: sourceId },
        select: { followLinkPattern: true },
      });
      const moved = await tx.$executeRaw`
        UPDATE "FestivalSource" s
        SET url = ${url},
          "followLinkPattern" = CASE WHEN ${Boolean(clearFollowLink)} THEN NULL ELSE "followLinkPattern" END,
          "httpEtag" = NULL, "httpLastModified" = NULL,
          "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC',
          "legacyReviewAfter" = greatest(clock_timestamp() AT TIME ZONE 'UTC', "lastAttemptAt")
        WHERE s.id = ${sourceId} AND s.url = ${expectedUrl} AND s."editionId" = ${editionId}
          AND enabled AND "deprecatedAt" IS NULL AND "fetchUrl" IS NULL
          AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" <= (clock_timestamp() AT TIME ZONE 'UTC'))
          AND "leaseRecipeAttemptId" IS NULL AND "reviewPinId" IS NULL
          AND EXISTS (SELECT 1 FROM "FestivalEdition" e WHERE e.id = s."editionId" AND e."recordState" = 'CURRENT'
            AND e.year = s."editionYear" AND e."festivalId" = s."festivalId" FOR SHARE)
      `;
      if (moved !== 1) throw new RecipeSelectionConflictError("Source is not eligible for a move");
      const source = await tx.festivalSource.findUniqueOrThrow({
        where: { id: sourceId },
        include: { edition: { select: { festivalId: true, year: true } } },
      });
      mapSource(source);
      const audit = await tx.adminAuditEntry.create({
        data: {
          actorId,
          actorLabel: "administrator",
          action: sourceMoveAction,
          resourceKey: sourceId,
          beforeValue: { url: expectedUrl, followLinkPattern: previous?.followLinkPattern ?? null },
          afterValue: { url, followLinkPattern: source.followLinkPattern },
          metadata: { editionId, reason },
        },
        select: { id: true },
      });
      return { sourceId, url, nextRunAt: source.nextRunAt, auditId: audit.id };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

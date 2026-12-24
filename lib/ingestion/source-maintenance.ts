import type { PrismaClient } from "@prisma/client";
import { z } from "zod";
import { RecipeSelectionConflictError } from "./recipes/activation.ts";
import { lockRecipeReviewAdministrator } from "./recipes/review-preflight.ts";

export const sourceMaintenanceAction = "importer.source.maintenance.recorded";

/** The parts of maintenance work that no other audit entry shows. See docs/source-metrics.md. */
export const maintenanceRecord = z.discriminatedUnion("event", [
  z.strictObject({
    event: z.literal("started"),
    kind: z.enum(["onboarding", "repair"]),
    reason: z.enum([
      "newSource",
      "pageMoved",
      "markupChanged",
      "newFields",
      "wrongData",
      "accessBlocked",
      "other",
    ]),
  }),
  z.strictObject({
    event: z.literal("codeRelease"),
    commit: z.string().regex(/^[0-9a-f]{40}$/),
  }),
  z.strictObject({ event: z.literal("closed") }),
]);

export const sourceMaintenanceInput = z.strictObject({
  operation: z.literal("recordMaintenance"),
  sourceId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/),
  record: maintenanceRecord,
});

/** Append one audit entry. It changes neither the source nor its schedule. */
export async function recordSourceMaintenance(
  db: PrismaClient,
  value: z.input<typeof sourceMaintenanceInput>,
  actorId: string,
  deployedCommit = process.env.DEPLOYED_COMMIT,
) {
  const { sourceId, record } = sourceMaintenanceInput.parse(value);
  if (record.event === "codeRelease" && record.commit !== deployedCommit)
    throw new RecipeSelectionConflictError("This commit is not the running release");
  return db.$transaction(async (tx) => {
    await lockRecipeReviewAdministrator(tx, actorId);
    if (!(await tx.festivalSource.count({ where: { id: sourceId } })))
      throw new RecipeSelectionConflictError("No source has this ID");
    const audit = await tx.adminAuditEntry.create({
      data: {
        actorId,
        actorLabel: "administrator",
        action: sourceMaintenanceAction,
        resourceKey: sourceId,
        metadata: { maintenance: record },
      },
      select: { id: true, createdAt: true },
    });
    return { auditId: audit.id, recordedAt: audit.createdAt };
  });
}

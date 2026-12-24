import { PROGRAM_ACQUISITION_MS } from "../program-budgets.ts";
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import {
  MAX_ORIGIN_PAUSE_MS,
  RECIPE_ACQUISITION_MS,
  recipeOriginRetryAt,
  type RecipeOriginBudget,
} from "./origin-budget.ts";

/** One persisted slot per canonical HTTPS origin, independent of binding, edition and revision. */
export function createPostgresRecipeOriginBudget(
  db: PrismaClient,
  kind: "recipe" | "program" = "recipe",
): RecipeOriginBudget {
  const leaseMs = (kind === "program" ? PROGRAM_ACQUISITION_MS : RECIPE_ACQUISITION_MS) + 10_000;
  return async (origin) => {
    const owner = randomUUID();
    // Older releases stored pauses without a maximum. Such a row does not block, and the claim clears it.
    const won = await db.$executeRaw`
      INSERT INTO "ImporterRecipeOriginBudget" ("origin", "owner", "expiresAt")
      VALUES (${origin}, ${owner}, clock_timestamp() + ${leaseMs} * interval '1 millisecond')
      ON CONFLICT ("origin") DO UPDATE SET "owner" = ${owner},
        "expiresAt" = clock_timestamp() + ${leaseMs} * interval '1 millisecond', "retryAtMs" = 0
      WHERE ("ImporterRecipeOriginBudget"."owner" IS NULL
          OR "ImporterRecipeOriginBudget"."expiresAt" <= clock_timestamp())
        AND ("ImporterRecipeOriginBudget"."retryAtMs" <= extract(epoch FROM clock_timestamp()) * 1000
          OR "ImporterRecipeOriginBudget"."retryAtMs"
            > extract(epoch FROM clock_timestamp()) * 1000 + ${MAX_ORIGIN_PAUSE_MS})
    `;
    if (won !== 1) {
      // This is a diagnostic read only: a concurrently released slot is retried by the next run.
      const [paused] = await db.$queryRaw<{ retryAtMs: bigint }[]>`
        SELECT "retryAtMs" FROM "ImporterRecipeOriginBudget"
        WHERE "origin" = ${origin} AND "retryAtMs" > extract(epoch FROM clock_timestamp()) * 1000
      `;
      return paused
        ? { reason: "originPaused", retryAt: Number(paused.retryAtMs) }
        : { reason: "originBusy" };
    }
    return {
      async finish(retryAfter) {
        // Keep the database clock as authority even for delta-seconds Retry-After.
        // This transaction never spans DNS, the request, or the body read.
        return db.$transaction(async (tx) => {
          let retryAt = BigInt(0);
          if (retryAfter !== undefined) {
            const [time] = await tx.$queryRaw<[{ epochMs: bigint }]>`
              SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS "epochMs"
            `;
            retryAt = BigInt(recipeOriginRetryAt(retryAfter, Number(time.epochMs)));
          }
          const updated = await tx.$executeRaw`
            UPDATE "ImporterRecipeOriginBudget" SET "owner" = NULL, "expiresAt" = NULL,
              "retryAtMs" = greatest("retryAtMs", ${retryAt})
            WHERE "origin" = ${origin} AND "owner" = ${owner} AND "expiresAt" > clock_timestamp()
          `;
          return updated === 1;
        });
      },
    };
  };
}

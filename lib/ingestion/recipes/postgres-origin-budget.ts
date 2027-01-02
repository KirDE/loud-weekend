import { PROGRAM_ACQUISITION_MS } from "../program-budgets.ts";
import { randomUUID } from "node:crypto";
import type { Database } from "../../database.ts";
import {
  MAX_ORIGIN_PAUSE_MS,
  recipeOriginRetryAt,
  type RecipeOriginBudget,
} from "./origin-budget.ts";

/** One persisted slot per canonical HTTPS origin, independent of binding, edition and revision. */
export function createPostgresRecipeOriginBudget(database: Database): RecipeOriginBudget {
  const leaseMs = PROGRAM_ACQUISITION_MS + 10_000;
  return async (origin) => {
    const owner = randomUUID();
    // Older releases stored pauses without a maximum. Such a row does not block, and the claim clears it.
    const { sql } = database.raw;
    const claim = sql`
      INSERT INTO "ImporterRecipeOriginBudget" ("origin", "owner", "expiresAt")
      VALUES (${origin}, ${owner}, clock_timestamp() + ${leaseMs}::int * interval '1 millisecond')
      ON CONFLICT ("origin") DO UPDATE SET "owner" = ${owner},
        "expiresAt" = clock_timestamp() + ${leaseMs}::int * interval '1 millisecond', "retryAtMs" = 0
      WHERE ("ImporterRecipeOriginBudget"."owner" IS NULL
          OR "ImporterRecipeOriginBudget"."expiresAt" <= clock_timestamp())
        AND ("ImporterRecipeOriginBudget"."retryAtMs" <= extract(epoch FROM clock_timestamp()) * 1000
          OR "ImporterRecipeOriginBudget"."retryAtMs"
            > extract(epoch FROM clock_timestamp()) * 1000 + ${MAX_ORIGIN_PAUSE_MS}::int)
    `;
    const { affectedRows } = await database.execute(claim.affectedCount().build());
    if (affectedRows !== 1) {
      // This is a diagnostic read only: a concurrently released slot is retried by the next run.
      const pause = sql`
        SELECT "retryAtMs" FROM "ImporterRecipeOriginBudget"
        WHERE "origin" = ${origin} AND "retryAtMs" > extract(epoch FROM clock_timestamp()) * 1000
      `;
      const [paused] = await database.query(pause.returnsRow({ retryAtMs: "pg/int8@1" }).build());
      return paused
        ? { reason: "originPaused", retryAt: Number(paused.retryAtMs) }
        : { reason: "originBusy" };
    }
    return {
      async finish(retryAfter) {
        // Keep the database clock as authority even for delta-seconds Retry-After.
        // This transaction never spans DNS, the request, or the body read.
        return database.transaction(async (tx) => {
          let retryAt = 0;
          if (retryAfter !== undefined) {
            const clock = sql`
              SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS "epochMs"
            `;
            const [time] = await tx.query(clock.returnsRow({ epochMs: "pg/int8@1" }).build());
            retryAt = recipeOriginRetryAt(retryAfter, Number(time.epochMs));
          }
          const release = sql`
            UPDATE "ImporterRecipeOriginBudget" SET "owner" = NULL, "expiresAt" = NULL,
              "retryAtMs" = greatest("retryAtMs", ${retryAt}::bigint)
            WHERE "origin" = ${origin} AND "owner" = ${owner} AND "expiresAt" > clock_timestamp()
          `;
          const released = await tx.execute(release.affectedCount().build());
          return released.affectedRows === 1;
        });
      },
    };
  };
}

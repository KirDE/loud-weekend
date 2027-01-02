import type { PrismaClient } from "@prisma/client";

/** Run a step while the database refuses every new row of a table. */
export async function withRefusedInserts<T>(
  db: PrismaClient,
  table:
    | "AdminAuditEntry"
    | "CatalogPlaylistRefresh"
    | "CatalogPublication"
    | "ImporterRecipeDraft"
    | "RecipeAttemptPin",
  step: () => Promise<T>,
) {
  await db.$executeRawUnsafe(`CREATE FUNCTION fixture_refusal() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'injected insert failure'; END; $$`);
  await db.$executeRawUnsafe(
    `CREATE TRIGGER fixture_refusal BEFORE INSERT ON "${table}" EXECUTE FUNCTION fixture_refusal()`,
  );
  try {
    return await step();
  } finally {
    await db.$executeRawUnsafe("DROP FUNCTION fixture_refusal() CASCADE");
  }
}

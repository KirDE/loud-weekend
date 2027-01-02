import { databaseOf } from "../../lib/database.ts";
import type { PrismaClient } from "@prisma/client";
import { readFreshnessEvidence } from "../../lib/catalog/freshness.ts";
import { missingFactDiagnostics } from "../../lib/ingestion/missing-facts.ts";

/** The public check time of an edition with one monitored source. */
export async function sourceCheckedAt(db: PrismaClient, editionId: string) {
  const { checksByEdition } = await readFreshnessEvidence(databaseOf(db), new Date());
  const [check, other] = checksByEdition.get(editionId) ?? [];
  if (!check || other) throw new Error("Expected one monitored source");
  return check.checkedAt;
}

/** Why the only source of an edition without dates or acts supplies none. */
export async function missingFactReason(db: PrismaClient, editionId: string) {
  const edition = (await missingFactDiagnostics(databaseOf(db))).find(({ id }) => id === editionId);
  if (edition?.sources.length !== 1) throw new Error("Expected one listed source");
  return edition.sources[0].reason;
}

import type { Prisma } from "@prisma/client";
import { readFreshnessEvidence } from "../../lib/catalog/freshness.ts";

/** The public check time of an edition with one monitored source. */
export async function sourceCheckedAt(db: Prisma.TransactionClient, editionId: string) {
  const { checksByEdition } = await readFreshnessEvidence(db, new Date());
  const [check, other] = checksByEdition.get(editionId) ?? [];
  if (!check || other) throw new Error("Expected one monitored source");
  return check.checkedAt;
}

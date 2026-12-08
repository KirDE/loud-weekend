import type { Prisma, PrismaClient } from "@prisma/client";

import { fingerprint } from "./agent-contract.ts";
import type { RecipeImportEvent } from "./recipes/import-event.ts";

type Database = PrismaClient | Prisma.TransactionClient;
export type ImportEvent =
  | { kind: "source"; sourceId: string; attemptId: string }
  | { kind: "repair"; repairId: string }
  | RecipeImportEvent;
export function repairRetryIdentity(repairId: string, hash: string, retryAt: string): string {
  return repairId + "-" + fingerprint({ hash, retryAt });
}

export async function queueImportEvent(
  db: Database,
  identity: string,
  event: ImportEvent,
  notBefore = new Date(),
) {
  // Called inside the transaction that persists the failed/reviewed attempt or repair.
  // A replay cannot reset an already delivered event.
  await db.operationalState.upsert({
    where: { key: "import-event-" + identity },
    create: {
      key: "import-event-" + identity,
      payload: { ...event, status: "pending", notBefore: notBefore.toISOString() },
    },
    update: {},
  });
}

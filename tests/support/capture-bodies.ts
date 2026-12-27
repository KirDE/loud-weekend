import type { PrismaClient } from "@prisma/client";

/** Leave one capture run as the native clean-up does after its expiry. */
export function dropCaptureBodies(db: PrismaClient, runId: string) {
  return db.importerRecipeCaptureBody.deleteMany({ where: { runId } });
}

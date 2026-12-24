import type { PrismaClient } from "@prisma/client";
import { inventoryReader, type RecipeTransport } from "./acquisition.ts";

/** Reports cannot look further back, and older cost rows are removed. */
export const METRICS_RETENTION_MS = 400 * 86_400_000;

/** Count the transport of one live run. The caller sets how the run ended. */
export function meterAttempt(transport: RecipeTransport) {
  const usage = { requests: 0, responseBytes: 0 };

  function countBody(response: Response) {
    if (!response.body) return response;
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
        transform(chunk, controller) {
          usage.responseBytes += chunk.byteLength;
          controller.enqueue(chunk);
        },
      }),
    );
    // A constructed response has no address, but the acquisition compares it.
    return Object.defineProperties(new Response(body, response), {
      url: { value: response.url },
      redirected: { value: response.redirected },
    });
  }

  const requestForBinding: RecipeTransport = (binding) => {
    const request = transport(binding);
    return async (url, options) => {
      usage.requests++;
      return countBody(await request(url, options));
    };
  };
  const inventory = inventoryReader(transport);
  if (inventory)
    requestForBinding.inventory = async (url, options, signal) => {
      usage.requests++;
      return countBody(await inventory(url, options, signal));
    };
  return { usage, requestForBinding, outcome: "error", reason: undefined as string | undefined };
}
export type AttemptMeter = ReturnType<typeof meterAttempt>;

/**
 * The run is already settled, so a lost row must not change its result: the report counts the
 * run without a cost. Each row removes the expired ones, which bounds the table without a job.
 */
export async function recordAttemptCost(
  db: PrismaClient,
  attemptPinId: string,
  { usage, outcome, reason }: AttemptMeter,
) {
  const finishedAt = new Date();
  try {
    await db.recipeAttemptCost.createMany({
      data: { attemptPinId, finishedAt, outcome, reason, ...usage },
      skipDuplicates: true,
    });
    await db.recipeAttemptCost.deleteMany({
      where: { finishedAt: { lt: new Date(finishedAt.getTime() - METRICS_RETENTION_MS) } },
    });
  } catch {
    /* Counted as a run without a recorded cost. */
  }
}

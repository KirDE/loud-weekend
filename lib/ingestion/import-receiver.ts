import type { DatabaseReader } from "../database.ts";
import { importReceiverVersion } from "./import-event-transport.mjs";

const key = "import-receiver:v1";

/** Remember which receiver asked last. The first versions sent no number. */
export async function recordImportReceiver({ orm }: DatabaseReader, sent: string | null) {
  const version = /^[1-9]\d{0,3}$/.test(sent ?? "") ? Number(sent) : 1;
  const payload = { version, seenAt: new Date().toISOString() };
  await orm.public.OperationalState.upsert({
    create: { key, payload },
    update: { payload },
    conflictOn: ["key"],
  });
}

/** Whether the agent's host runs the receiver that this release expects. */
export async function readImportReceiver({ orm }: DatabaseReader) {
  const state = await orm.public.OperationalState.where({ key }).select("payload").first();
  const { version, seenAt } = (state?.payload ?? {}) as { version?: number; seenAt?: string };
  const status = !version ? "unknown" : version < importReceiverVersion ? "outdated" : "ok";
  return {
    status,
    expected: importReceiverVersion,
    version: version ?? null,
    seenAt: seenAt ?? null,
  };
}

import type { DispatchEvent } from "./import-events.ts";
export const candidateResponseLimit: number;
export function candidateDatePayloadFits(
  after: unknown,
  changes: unknown,
  evidence: unknown,
): boolean;
export function validDispatchEvent(value: unknown): boolean;
export function transportConfigured(env?: NodeJS.ProcessEnv): boolean;
export function sendImportEvent(
  event: DispatchEvent,
  env?: NodeJS.ProcessEnv,
): Promise<void | "obsolete">;

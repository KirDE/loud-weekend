import type { RecipeDispatchEvent } from "./recipes/import-event.ts";
export const candidateResponseLimit: number;
export function validRosterEvidence(item: unknown): boolean;
export function validRosterCreditText(value: unknown): boolean;
export function pageRosterEffects(
  hasNewArtists: boolean,
): ["appendRoster"] | ["appendRoster", "createUnresolvedArtists"];
export function candidateDatePayloadFits(
  after: unknown,
  changes: unknown,
  evidence: unknown,
): boolean;
export function validDispatchEvent(value: unknown): boolean;
export function transportConfigured(env?: NodeJS.ProcessEnv): boolean;
export function sendImportEvent(
  event: RecipeDispatchEvent,
  env?: NodeJS.ProcessEnv,
): Promise<void | "obsolete">;

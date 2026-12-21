// Shared by the importer and the dependency-free repair client.
const MiB = 1024 * 1024;
export const PROGRAM_PAGE_BYTES = MiB;
export const DECLARED_PROGRAM_BYTES = 2 * MiB;
export const PROGRAM_INPUT_BYTES = 4 * MiB;
export const SEQUENCE_BODY_BYTES = 3 * MiB;
export const MAX_RECIPE_PROGRAM_BYTES = 512 * 1024;
export const MAX_SEQUENCE_PAGES = 96;
export const PROGRAM_WALL_MS = 7_500;

// These exact values are part of registered pairs and V3 seals.
export const PROGRAM_DECLARATIONS = [1_048_576, DECLARED_PROGRAM_BYTES] as const;
export function isProgramDeclaration(bytes: unknown) {
  return PROGRAM_DECLARATIONS.some((limit) => limit === bytes);
}

// Only a previously authorized HTML role can use the global declared-page budget.
// Keep its original declaration in the binding, manifest and repair evidence.
export function programPageLimit(declaration: number | undefined) {
  return isProgramDeclaration(declaration) ? DECLARED_PROGRAM_BYTES : PROGRAM_PAGE_BYTES;
}

// One UTF-8 byte can require six JSON bytes. Leave room for receipts, routes and digests.
export const RECIPE_REQUEST_BYTES = 6 * PROGRAM_INPUT_BYTES + MiB;
export const REPAIR_REQUEST_BYTES = 6 * 2 * MAX_RECIPE_PROGRAM_BYTES + 4096;
export const REPAIR_RESPONSE_BYTES =
  6 * (2 * SEQUENCE_BODY_BYTES + 2 * MAX_RECIPE_PROGRAM_BYTES) + MiB;

// Replay the old and proposed pairs on two samples, then verify the selection again.
export const REPAIR_HTTP_MS = 10 * PROGRAM_WALL_MS + 15_000;
export const REPAIR_RELAY_MS = REPAIR_HTTP_MS + 15_000;
export const REPAIR_CLIENT_MS = REPAIR_RELAY_MS + 15_000;

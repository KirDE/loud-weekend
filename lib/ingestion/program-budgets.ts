// Shared by the importer and the dependency-free repair client.
const MiB = 1024 * 1024;
export const PROGRAM_PAGE_BYTES = 10 * MiB;
export const PROGRAM_INPUT_BYTES = 50 * MiB;
export const SEQUENCE_BODY_BYTES = PROGRAM_INPUT_BYTES;
export const MAX_RECIPE_PROGRAM_BYTES = 512 * 1024;
export const MAX_SEQUENCE_PAGES = 96;
export const PROGRAM_CPU_MS = 5_000;
export const PROGRAM_WALL_MS = 30_000;
export const PROGRAM_VM_BYTES = 256 * MiB;
export const PROGRAM_WORKER_HEAP_MIB = 256;

// The declaration pins a reviewed HTML role and remains part of its registered pair and V3 seal.
export const PROGRAM_DECLARATIONS = [MiB, 2 * MiB, PROGRAM_PAGE_BYTES] as const;
export function isProgramDeclaration(bytes: unknown) {
  return PROGRAM_DECLARATIONS.some((limit) => limit === bytes);
}

// One source can retain a control, healthy run and failure, including result and document floors.
// Only an approved selection can use the additional space for a replacement control.
export const SOURCE_CAPTURE_BYTES = 160 * MiB;
export const SOURCE_CONTROL_RESERVE_BYTES = 54 * MiB;
export const CAPTURE_QUOTA_BYTES = 256 * MiB;
export const PROGRAM_TRANSACTION_MS = 3 * PROGRAM_WALL_MS + 30_000;
export const PROGRAM_ACQUISITION_MS = 2 * PROGRAM_WALL_MS;
export const PROGRAM_LEASE_MS = PROGRAM_ACQUISITION_MS + 6 * PROGRAM_WALL_MS;

// One UTF-8 byte can require six JSON bytes. Include receipts, routes and digests.
export const RECIPE_REQUEST_BYTES = 6 * PROGRAM_INPUT_BYTES + MiB;
export const REPAIR_REQUEST_BYTES = 6 * 2 * MAX_RECIPE_PROGRAM_BYTES + 4096;
// Large artifacts use base64 on the wire, so even two escaped samples fit a single JS string.
export const REPAIR_RESPONSE_BYTES =
  Math.ceil((2 * (PROGRAM_INPUT_BYTES + MAX_RECIPE_PROGRAM_BYTES) * 4) / 3) + 2 * MiB;

// Allow collection and replay, including independent checks and re-reading both controls during repair.
export const PROGRAM_HTTP_MS = PROGRAM_LEASE_MS + 30_000;
export const PROGRAM_RELAY_MS = PROGRAM_HTTP_MS + 15_000;
export const PROGRAM_CLIENT_MS = PROGRAM_RELAY_MS + 15_000;
export const REPAIR_HTTP_MS = 10 * PROGRAM_WALL_MS + 4 * PROGRAM_TRANSACTION_MS;
export const REPAIR_RELAY_MS = REPAIR_HTTP_MS + 30_000;
export const REPAIR_CLIENT_MS = REPAIR_RELAY_MS + 30_000;

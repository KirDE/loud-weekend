import { z } from "zod";
import {
  captureAcquisition,
  captureIdentity,
  captureInput,
  captureTimestamp,
  sha256Text,
  type Capture,
  type CaptureAcquisition,
} from "./capture.ts";
import { diagnoseRecipeReplay } from "./replay.ts";
import { MAX_DOCUMENT_BYTES, MAX_DOCUMENTS, validateRecipePair } from "./schema.ts";

export const RECIPE_DIAGNOSTICS_ENGINE = "recipe-diagnostics-v1";

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const documentDescriptor = captureIdentity.extend({
  bytes: z.number().int().min(0).max(MAX_DOCUMENT_BYTES),
  sha256: digest,
});
const manifestV1 = z.strictObject({
  version: z.literal(1),
  engine: z.literal(RECIPE_DIAGNOSTICS_ENGINE),
  pairSha256: digest,
  expiresAt: captureTimestamp,
  documents: z.array(z.unknown()).max(MAX_DOCUMENTS).pipe(z.array(documentDescriptor)),
});

const acquiredDocument = documentDescriptor
  .extend({ acquisition: captureAcquisition })
  .refine(
    ({ url, acquisition }) => acquisition.requestedUrl === url && acquisition.finalUrl === url,
  );
const manifestV2 = manifestV1.extend({
  version: z.literal(2),
  documents: z.array(z.unknown()).max(MAX_DOCUMENTS).pipe(z.array(acquiredDocument)),
});
const manifestSchema = z.discriminatedUnion("version", [manifestV1, manifestV2]);

type Pair = ReturnType<typeof validateRecipePair>;
export type SealedRecipeReplayResult =
  | { status: "replayed"; preview: ReturnType<typeof diagnoseRecipeReplay> }
  | { status: "unavailable"; reason: "missingManifest" | "missingDocument" | "expired" }
  | { status: "invalid" };

function describe({ url, format, observedAt, body }: Capture) {
  return { url, format, observedAt, bytes: Buffer.byteLength(body), sha256: sha256Text(body) };
}

function allowedRoutes({ binding, recipe }: Pair) {
  return new Map(
    recipe.steps.map(
      ({ access, format }) =>
        [
          binding.origin + (access.kind === "entry" ? binding.entryPath : access.targetPath),
          format,
        ] as const,
    ),
  );
}

function captureMap(inputs: readonly unknown[], routes: ReturnType<typeof allowedRoutes>) {
  if (!Array.isArray(inputs) || inputs.length > routes.size) return null;
  const byUrl = new Map<string, Capture>();
  for (const input of inputs) {
    const parsed = captureInput.safeParse(input);
    if (!parsed.success) return null;
    const { url, format } = parsed.data;
    if (routes.get(url) !== format || byUrl.has(url)) return null;
    byUrl.set(url, parsed.data);
  }
  return byUrl;
}

function describeAcquisition(captures: Capture[], acquisition: readonly CaptureAcquisition[]) {
  if (acquisition.length !== captures.length)
    throw new Error("Missing capture acquisition receipts");
  const byUrl = new Map(acquisition.map((receipt) => [receipt.requestedUrl, receipt]));
  return captures.map((capture) => ({
    ...describe(capture),
    acquisition: byUrl.get(capture.url),
  }));
}

/** Call only with public parser inputs from the approved acquisition boundary. Does not parse or store them. */
export function prepareRecipeCaptureSet(
  binding: unknown,
  recipe: unknown,
  captures: readonly Capture[],
  expiresAt: string,
  acquisition?: readonly CaptureAcquisition[],
) {
  const pair = validateRecipePair(binding, recipe);
  const routes = allowedRoutes(pair);
  const inputs = captureMap(captures, routes);
  if (!inputs) throw new Error("Invalid captured documents");
  const ordered = [...routes.keys()].flatMap((url) => {
    const capture = inputs.get(url);
    return capture ? [capture] : [];
  });
  const shared = {
    engine: RECIPE_DIAGNOSTICS_ENGINE,
    pairSha256: sha256Text(JSON.stringify(pair)),
    expiresAt,
  };
  const manifest =
    acquisition === undefined
      ? manifestV1.parse({ version: 1, ...shared, documents: ordered.map(describe) })
      : manifestV2.parse({
          version: 2,
          ...shared,
          documents: describeAcquisition(ordered, acquisition),
        });
  if (manifest.documents.some((doc) => doc.observedAt >= manifest.expiresAt)) {
    throw new Error("Capture must precede expiry");
  }
  return { manifest, sha256: sha256Text(JSON.stringify(manifest)), captures: ordered };
}

export function sealRecipeCaptures(
  binding: unknown,
  recipe: unknown,
  captures: readonly Capture[],
  expiresAt: string,
  acquisition?: readonly CaptureAcquisition[],
) {
  const { manifest, sha256 } = prepareRecipeCaptureSet(
    binding,
    recipe,
    captures,
    expiresAt,
    acquisition,
  );
  return { manifest, sha256 };
}

/** Read only after obtaining the expected digest from the trusted run record. */
export function readSealedRecipeManifest(storedManifest: unknown, expectedSha256: string) {
  const manifest = manifestSchema.safeParse(storedManifest);
  return manifest.success && sha256Text(JSON.stringify(manifest.data)) === expectedSha256
    ? manifest.data
    : null;
}

/** The expected digest must come from the trusted run record, never from the restored payload. */
export function replaySealedRecipe(
  binding: unknown,
  recipe: unknown,
  expectedSha256: string,
  storedManifest: unknown,
  storedCaptures: readonly unknown[],
  now: string,
): SealedRecipeReplayResult {
  if (!digest.safeParse(expectedSha256).success || !captureTimestamp.safeParse(now).success) {
    return { status: "invalid" };
  }
  if (storedManifest === null) return { status: "unavailable", reason: "missingManifest" };
  const manifest = readSealedRecipeManifest(storedManifest, expectedSha256);
  if (!manifest) return { status: "invalid" };
  let pair: Pair;
  try {
    pair = validateRecipePair(binding, recipe);
  } catch {
    return { status: "invalid" };
  }
  if (manifest.pairSha256 !== sha256Text(JSON.stringify(pair))) return { status: "invalid" };

  const { documents, expiresAt } = manifest;
  if (now >= expiresAt) return { status: "unavailable", reason: "expired" };
  const routes = allowedRoutes(pair);
  const expected = new Map(documents.map((doc) => [doc.url, doc]));
  if (
    expected.size !== documents.length ||
    documents.some((doc) => routes.get(doc.url) !== doc.format || doc.observedAt > now)
  ) {
    return { status: "invalid" };
  }
  const inputs = captureMap(storedCaptures, routes);
  if (!inputs) return { status: "invalid" };
  for (const capture of inputs.values()) {
    const doc = expected.get(capture.url);
    const actual = describe(capture);
    if (
      !doc ||
      actual.format !== doc.format ||
      actual.observedAt !== doc.observedAt ||
      actual.bytes !== doc.bytes ||
      actual.sha256 !== doc.sha256
    ) {
      return { status: "invalid" };
    }
  }
  if (inputs.size !== expected.size) return { status: "unavailable", reason: "missingDocument" };
  return {
    status: "replayed",
    preview: diagnoseRecipeReplay(pair.binding, pair.recipe, [...inputs.values()]),
  };
}

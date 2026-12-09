import { z } from "zod";
import { archiveWatchProof } from "./archive-watch.ts";
import {
  captureAcquisition,
  captureFailure,
  captureIdentity,
  captureInput,
  captureTimestamp,
  sha256Text,
  type Capture,
  type CaptureAcquisition,
  type CaptureFailure,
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
export const acquisitionFailureList = z
  .array(z.unknown())
  .max(MAX_DOCUMENTS)
  .pipe(z.array(captureFailure));
const calendarDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const admissionInterval = z.strictObject({
  stepId: z.string().max(64),
  documentSha256: digest,
  startDate: calendarDay,
  endDate: calendarDay,
});
const linkedAdmissionEvidence = z.strictObject({
  homepage: admissionInterval.optional(),
  link: z
    .strictObject({
      parentStepId: z.string().max(64),
      parentDocumentSha256: digest,
      linkSelector: z.string().max(500),
      targetUrl: captureIdentity.shape.url,
      outcome: z.enum(["approved", "absent", "rejected"]),
      form: z.enum(["absolute", "rootRelative"]).optional(),
    })
    .optional(),
  child: admissionInterval
    .extend({ stock: z.enum(["available", "soldOut", "unknown"]) })
    .optional(),
});
const manifestV2 = manifestV1.extend({
  version: z.literal(2),
  documents: z.array(z.unknown()).max(MAX_DOCUMENTS).pipe(z.array(acquiredDocument)),
  acquisitionFailures: acquisitionFailureList.optional(),
  linkedAdmission: linkedAdmissionEvidence.optional(),
  archiveWatch: archiveWatchProof.optional(),
});
const manifestSchema = z.discriminatedUnion("version", [manifestV1, manifestV2]);

type Preview = ReturnType<typeof diagnoseRecipeReplay>;
type Pair = ReturnType<typeof validateRecipePair>;
export type SealedRecipeReplayResult =
  | { status: "replayed"; preview: Preview; acquisitionFailures?: CaptureFailure[] }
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

function matchesFailedSteps(failures: CaptureFailure[], preview: Preview) {
  const eligible = new Set(
    preview.steps.flatMap((step) =>
      step.outcome === "failed" && step.reason === "captureUnavailable" ? [step.stepId] : [],
    ),
  );
  return failures.every(({ stepId }) => eligible.delete(stepId));
}

function admissionIntervalProof(step: Preview["steps"][number]) {
  if (step.outcome !== "collected" || !step.dateRange) return;
  return {
    stepId: step.stepId,
    documentSha256: step.evidence.documentSha256,
    startDate: step.dateRange.startDate,
    endDate: step.dateRange.endDate,
  };
}

function describeLinkedAdmission({ steps: [entry, child] }: Preview) {
  const homepage = admissionIntervalProof(entry);
  const childInterval = admissionIntervalProof(child);
  const failedLink = "linkFailure" in child ? child.linkFailure : undefined;
  const proof = child.discovery ?? failedLink;
  const link = proof && {
    parentStepId: proof.parentStepId,
    parentDocumentSha256: proof.parentDocumentSha256,
    linkSelector: proof.linkSelector,
    targetUrl: proof.targetUrl,
    outcome: child.discovery
      ? "approved"
      : child.outcome === "notApplicable"
        ? "absent"
        : "rejected",
    ...(child.discovery && { form: child.discovery.linkForm }),
  };
  return {
    ...(homepage && { homepage }),
    ...(link && { link }),
    ...(childInterval &&
      child.outcome === "collected" &&
      child.pricedAdmission && {
        child: { ...childInterval, stock: child.pricedAdmission.state },
      }),
  };
}

/** Call only with public parser inputs from the approved acquisition boundary. Does not parse or store them. */
export function prepareRecipeCaptureSet(
  binding: unknown,
  recipe: unknown,
  captures: readonly Capture[],
  expiresAt: string,
  acquisition?: readonly CaptureAcquisition[],
  failures?: readonly CaptureFailure[],
) {
  const pair = validateRecipePair(binding, recipe);
  const routes = allowedRoutes(pair);
  const inputs = captureMap(captures, routes);
  if (!inputs) throw new Error("Invalid captured documents");
  const ordered = [...routes.keys()].flatMap((url) => {
    const capture = inputs.get(url);
    return capture ? [capture] : [];
  });
  if (failures?.length && !acquisition) throw new Error("Missing capture acquisition receipts");
  const acquisitionFailures = failures?.length ? acquisitionFailureList.parse(failures) : undefined;
  const preview =
    acquisitionFailures ||
    (acquisition !== undefined &&
      (pair.recipe.linkedAdmission || pair.recipe.steps[0].archiveWatch))
      ? diagnoseRecipeReplay(pair.binding, pair.recipe, ordered)
      : undefined;
  if (acquisitionFailures && preview && !matchesFailedSteps(acquisitionFailures, preview))
    throw new Error("Invalid acquisition failures");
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
          ...(acquisitionFailures && { acquisitionFailures }),
          ...(preview &&
            pair.recipe.linkedAdmission && {
              linkedAdmission: describeLinkedAdmission(preview),
            }),
          ...(preview?.archiveWatch && { archiveWatch: preview.archiveWatch }),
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
  failures?: readonly CaptureFailure[],
) {
  const { manifest, sha256 } = prepareRecipeCaptureSet(
    binding,
    recipe,
    captures,
    expiresAt,
    acquisition,
    failures,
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

export function readSealedRecipePair(binding: unknown, recipe: unknown, pairSha256: string) {
  try {
    const pair = validateRecipePair(binding, recipe);
    return pairSha256 === sha256Text(JSON.stringify(pair)) ? pair : null;
  } catch {
    return null;
  }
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
  const pair = readSealedRecipePair(binding, recipe, manifest.pairSha256);
  if (!pair) return { status: "invalid" };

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
  const preview = diagnoseRecipeReplay(pair.binding, pair.recipe, [...inputs.values()]);
  const acquisitionFailures = manifest.version === 2 ? manifest.acquisitionFailures : undefined;
  if (acquisitionFailures && !matchesFailedSteps(acquisitionFailures, preview)) {
    return { status: "invalid" };
  }
  if (manifest.version === 2) {
    const linked = pair.recipe.linkedAdmission ? describeLinkedAdmission(preview) : undefined;
    if (JSON.stringify(manifest.linkedAdmission) !== JSON.stringify(linked))
      return { status: "invalid" };
    if (JSON.stringify(manifest.archiveWatch) !== JSON.stringify(preview.archiveWatch))
      return { status: "invalid" };
  }
  return { status: "replayed", preview, ...(acquisitionFailures && { acquisitionFailures }) };
}

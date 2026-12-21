import { z } from "zod";
import {
  programPageLimit,
  PROGRAM_INPUT_BYTES,
  DECLARED_PROGRAM_BYTES,
} from "../program-budgets.ts";
import { inventoryMediaType, inventoryRoute } from "./inventory-document.ts";
import {
  pageFormat,
  pageLogo,
  logoProjection,
  logoOrderMatches,
  publicPagePin,
} from "../public-page-route.mjs";
import { programDateFailureReason, programDateInterval } from "../recipe-program/date-evidence.ts";
import {
  programEvidenceLocator,
  programLineupDateSelector,
  programLineupFailureReason,
} from "../recipe-program/evidence.ts";
import {
  MAX_SEQUENCE_PAGES,
  SEQUENCE_BODY_BYTES,
  SEQUENCE_PAGE_BYTES,
  MAX_SERIALIZED_RESULT_BYTES,
  programFailureReason,
  readCapturedProgramResult,
  type RecipeProgramResult,
  RECIPE_PROGRAM_ENGINE,
} from "../recipe-program/protocol.ts";
import { archiveWatchProof } from "./archive-watch.ts";
import {
  captureAcquisition,
  captureFailure,
  captureIdentity,
  captureInputFor,
  captureTimestamp,
  programCaptureFormat,
  sha256Text,
  supportsCaptureFormat,
  supportsPageFormat,
  type Capture,
  type CaptureAcquisition,
  type CaptureFailure,
} from "./capture.ts";
import {
  validNativeProgramCount,
  parseProgramCapture,
  prepareProgramCaptureInput,
  programDocumentMaxBytes,
  programDocumentRoutes,
  proveProgramHtmlChainCaptures,
  ticketDocumentRoutes,
  type ProgramHtmlChainProof,
} from "./program-captures.ts";
import {
  chainedProgramHtmlTargetPath,
  programHtmlDiscovery,
  programHtmlUrls,
  type ProgramHtmlDiscovery,
} from "./program-html-links.ts";
import { diagnoseRecipeReplay } from "./replay.ts";
import {
  MAX_DECLARED_DOCUMENT_BYTES,
  programByteDeclaration,
  MAX_DOCUMENT_BYTES,
  MAX_DOCUMENTS,
  selectedProgramLink,
  recipeBinding,
  recipeEntryFetchUrl,
  recipeProgram,
  recipeStepByteLimit,
  recipeStepPath,
  validateRecipePair,
  type RecipeBinding,
} from "./schema.ts";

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

const acquisitionDescriptor = documentDescriptor.extend({
  bytes: z.number().int().min(0).max(MAX_DECLARED_DOCUMENT_BYTES),
  acquisition: captureAcquisition,
  maxBytes: z.literal(MAX_DECLARED_DOCUMENT_BYTES).optional(),
});
function sameOriginDirectCapture(url: string, requestedUrl: string) {
  const destination = URL.parse(requestedUrl);
  return (
    destination?.protocol === "https:" &&
    destination.origin === URL.parse(url)?.origin &&
    destination.origin + destination.pathname === requestedUrl
  );
}
const acquiredDocument = acquisitionDescriptor.refine(
  ({ url, format, acquisition: { requestedUrl, finalUrl }, bytes, maxBytes }) =>
    requestedUrl === finalUrl &&
    (requestedUrl === url ||
      (format === "html" && maxBytes && sameOriginDirectCapture(url, requestedUrl))) &&
    bytes <= (maxBytes ?? MAX_DOCUMENT_BYTES),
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
const manifestV2 = manifestV1
  .extend({
    version: z.literal(2),
    documents: z.array(z.unknown()).max(MAX_DOCUMENTS).pipe(z.array(acquiredDocument)),
    acquisitionFailures: acquisitionFailureList.optional(),
    linkedAdmission: linkedAdmissionEvidence.optional(),
    archiveWatch: archiveWatchProof.optional(),
  })
  .refine(
    ({ documents, archiveWatch }) =>
      documents.filter(({ maxBytes }) => maxBytes !== undefined).length <= 1 &&
      documents.reduce((sum, { bytes }) => sum + bytes, 0) <= MAX_DOCUMENTS * MAX_DOCUMENT_BYTES &&
      documents.every(
        ({ acquisition, url }) =>
          acquisition.requestedUrl === url || (documents.length === 1 && archiveWatch),
      ),
  );
const programOutcome = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("candidate"), diagnostic: z.boolean() }),
  z.strictObject({ status: z.literal("lineup"), dateSelector: programEvidenceLocator }),
  z.strictObject({
    status: z.literal("lineupCards"),
    dateSelector: programEvidenceLocator.optional(),
  }),
  z.strictObject({
    status: z.literal("dates"),
    startDate: z.iso.date(),
    endDate: z.iso.date(),
    primaryStatement: z.string().min(1).max(1_200),
  }),
  z.strictObject({
    status: z.literal("failed"),
    reason: z.union([
      programFailureReason,
      programLineupFailureReason,
      programDateFailureReason,
      z.literal("programCandidateEvidenceUnproven"),
    ]),
  }),
]);
export type ProgramCaptureOutcome = z.infer<typeof programOutcome>;
const programResultDescriptor = z.strictObject({
  bytes: z.int().positive().max(MAX_SERIALIZED_RESULT_BYTES),
  sha256: digest,
  outcome: programOutcome,
});
const acquiredProgramDocument = acquisitionDescriptor
  .extend({
    format: programCaptureFormat,
    bytes: z.int().nonnegative().max(DECLARED_PROGRAM_BYTES),
    maxBytes: programByteDeclaration.optional(),
  })
  .refine(({ url, acquisition, bytes, maxBytes, format }) => {
    const { requestedUrl, finalUrl } = acquisition;
    if (
      bytes > programPageLimit(maxBytes) ||
      (maxBytes !== undefined && format !== "html") ||
      requestedUrl !== finalUrl
    )
      return false;
    if (format === "text")
      return (
        requestedUrl === url &&
        !!acquisition.contentType &&
        supportsCaptureFormat(acquisition.contentType, format)
      );
    if (requestedUrl === url) return true;
    return sameOriginDirectCapture(url, requestedUrl);
  });
type ProgramDocument = z.infer<typeof acquiredProgramDocument>;

function sequenceReceiptsMatch(documents: readonly ProgramDocument[]) {
  const origin = URL.parse(documents[0]?.url)?.origin;
  return (
    !!origin &&
    documents[0].format === "html" &&
    new Set(documents.map((doc) => doc.url)).size === documents.length &&
    new Set(documents.map((doc) => doc.acquisition.requestedUrl)).size === documents.length &&
    documents.reduce(
      (sum, doc) => sum + Math.max(doc.bytes, doc.acquisition.logo?.bytes ?? 0),
      0,
    ) <= SEQUENCE_BODY_BYTES &&
    documents.every(({ url, bytes, maxBytes, observedAt, acquisition, format }, index) => {
      const target = URL.parse(url);
      return (
        target?.protocol === "https:" &&
        (url === origin + target.pathname || (index > 0 && publicPagePin(url))) &&
        bytes > 0 &&
        bytes <= SEQUENCE_PAGE_BYTES &&
        maxBytes === undefined &&
        format !== "text" &&
        (acquisition.requestedUrl === url ||
          (index === 0 && sameOriginDirectCapture(url, acquisition.requestedUrl))) &&
        acquisition.finalUrl === acquisition.requestedUrl &&
        acquisition.contentType !== null &&
        supportsPageFormat(acquisition.contentType, format, url, acquisition.logo) &&
        (!index || documents[index - 1].observedAt <= observedAt)
      );
    })
  );
}

const programDescriptors = manifestV1
  .extend({
    version: z.literal(3),
    engine: z.literal(RECIPE_PROGRAM_ENGINE),
    programSha256: digest,
    programResult: programResultDescriptor.optional(),
    documents: z
      .array(z.unknown())
      .min(1)
      .max(MAX_SEQUENCE_PAGES)
      .pipe(z.array(acquiredProgramDocument)),
    linkedHtml: programHtmlDiscovery.optional(),
    pageSequence: z.literal(true).optional(),
  })
  .refine(({ documents, programResult, linkedHtml, pageSequence }) =>
    pageSequence
      ? !linkedHtml && sequenceReceiptsMatch(documents)
      : documents.length <= MAX_DOCUMENTS &&
        (!programResult || documents.length < MAX_DOCUMENTS) &&
        documents.filter(({ maxBytes }) => maxBytes !== undefined).length <= 1 &&
        documents.reduce((sum, { bytes }) => sum + bytes, 0) <= PROGRAM_INPUT_BYTES,
  );
const programManifest = programDescriptors.refine(
  (manifest) => !manifest.pageSequence || pageStorageFits(compactPages(manifest)),
  {
    message: "Page manifest exceeds storage limit",
  },
);
const manifestSchema = z.discriminatedUnion("version", [manifestV1, manifestV2, programManifest]);

// The optional last slot holds a logo receipt or the physical entry URL. Old tuples
// expand unchanged. The digest always covers the expanded v3 descriptors.
const storedPage = z
  .tuple([
    z.int().positive().max(SEQUENCE_PAGE_BYTES),
    captureIdentity.shape.url,
    captureIdentity.shape.format,
    captureTimestamp,
    digest,
    captureAcquisition.shape.status,
    captureAcquisition.shape.redirects,
    captureAcquisition.shape.contentType,
    z.union([captureIdentity.shape.url, captureAcquisition.shape.logo]).optional(),
  ])
  .transform(([bytes, url, format, observedAt, sha256, status, redirects, contentType, extra]) => ({
    url,
    format,
    observedAt,
    bytes,
    sha256,
    acquisition: {
      requestedUrl: typeof extra === "string" ? extra : url,
      finalUrl: typeof extra === "string" ? extra : url,
      redirects,
      status,
      contentType,
      ...(typeof extra === "object" && { logo: extra }),
    },
  }));
const storedPages = z.array(z.unknown()).min(1).max(MAX_SEQUENCE_PAGES).pipe(z.array(storedPage));

function compactPages(manifest: z.infer<typeof programDescriptors>) {
  const documents = manifest.documents.map(
    ({ bytes, url, format, observedAt, sha256, acquisition }) => [
      bytes,
      url,
      format,
      observedAt,
      sha256,
      acquisition.status,
      acquisition.redirects,
      acquisition.contentType,
      ...(acquisition.requestedUrl !== url ? [acquisition.requestedUrl] : []),
      ...(acquisition.logo ? [acquisition.logo] : []),
    ],
  );
  return { ...manifest, documents };
}

function pageStorageFits(stored: unknown) {
  // PostgreSQL jsonb::text inserts one space after each structural comma or colon.
  const json = JSON.stringify(stored);
  const spaces = json.replace(/"(?:[^"\\]|\\.)*"/gu, "").match(/[,:]/gu)?.length ?? 0;
  return Buffer.byteLength(json) + spaces <= 32768;
}

export function captureStorageManifest(manifest: z.infer<typeof manifestSchema>) {
  return manifest.version === 3 && manifest.pageSequence ? compactPages(manifest) : manifest;
}

function directTransportMatches(manifest: z.infer<typeof manifestSchema>, supplementUrl?: string) {
  if (manifest.version === 3 && manifest.pageSequence)
    return sequenceReceiptsMatch(manifest.documents);
  return (
    manifest.version !== 1 &&
    manifest.documents.every(
      ({ format, url, acquisition: { contentType } }) =>
        contentType === null ||
        (url === supplementUrl
          ? supportsPageFormat(contentType, format, url)
          : supportsCaptureFormat(contentType, format)),
    )
  );
}

function recipeAcquisitionMatches(binding: RecipeBinding, manifest: z.infer<typeof manifestV2>) {
  const logical = binding.origin + binding.entryPath;
  return manifest.documents.every(
    ({ url, acquisition }) =>
      acquisition.requestedUrl === (url === logical ? recipeEntryFetchUrl(binding) : url),
  );
}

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
      (step) =>
        [
          binding.origin + recipeStepPath(binding, step),
          { format: step.format, maxBytes: recipeStepByteLimit(step) },
        ] as const,
    ),
  );
}

function captureMap(inputs: readonly unknown[], routes: ReturnType<typeof allowedRoutes>) {
  if (!Array.isArray(inputs) || inputs.length > routes.size) return null;
  const byUrl = new Map<string, Capture>();
  for (const input of inputs) {
    const url = input && typeof input === "object" && "url" in input ? input.url : undefined;
    const route = typeof url === "string" ? routes.get(url) : undefined;
    if (!route) return null;
    const parsed = captureInputFor(route.maxBytes).safeParse(input);
    if (!parsed.success || parsed.data.format !== route.format) return null;
    if (byUrl.has(parsed.data.url)) return null;
    byUrl.set(parsed.data.url, parsed.data);
  }
  return byUrl;
}

function describeAcquisition(
  captures: Capture[],
  acquisition: readonly CaptureAcquisition[],
  routes?: ReadonlyMap<string, { maxBytes?: number }>,
  entryFetchUrl?: string,
) {
  if (acquisition.length !== captures.length)
    throw new Error("Missing capture acquisition receipts");
  const byUrl = new Map(acquisition.map((receipt) => [receipt.requestedUrl, receipt]));
  return captures.map((capture, index) => {
    const maxBytes = routes?.get(capture.url)?.maxBytes;
    return {
      ...describe(capture),
      acquisition: byUrl.get(index === 0 && entryFetchUrl ? entryFetchUrl : capture.url),
      ...(maxBytes !== undefined && maxBytes !== MAX_DOCUMENT_BYTES && { maxBytes }),
    };
  });
}

function matchesFailedSteps(failures: CaptureFailure[], preview: Preview, requireAll = false) {
  const eligible = new Set(
    preview.steps.flatMap((step) =>
      step.outcome === "failed" && step.reason === "captureUnavailable" ? [step.stepId] : [],
    ),
  );
  return (
    failures.every(({ stepId }) => eligible.delete(stepId)) && (!requireAll || eligible.size === 0)
  );
}

function declaredChildCollectionMatches(
  { binding, recipe }: Pair,
  inputs: Map<string, Capture>,
  preview: Preview,
  failures: CaptureFailure[],
) {
  const [entryStep, childStep] = recipe.steps;
  const entry = inputs.get(binding.origin + recipeStepPath(binding, entryStep));
  const child = inputs.get(binding.origin + recipeStepPath(binding, childStep));
  return (
    (!child ||
      (entry &&
        preview.steps[0].outcome === "collected" &&
        entry.observedAt <= child.observedAt)) &&
    matchesFailedSteps(failures, preview, true)
  );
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
  const declaredChild = pair.recipe.steps[1]?.access.kind === "declared";
  const extendedEntry = recipeStepByteLimit(pair.recipe.steps[0]) > MAX_DOCUMENT_BYTES;
  const requiresDirectProof = declaredChild || extendedEntry;
  if ((requiresDirectProof || failures?.length) && !acquisition)
    throw new Error("Missing capture acquisition receipts");
  const acquisitionFailures = failures?.length ? acquisitionFailureList.parse(failures) : undefined;
  const preview =
    declaredChild ||
    acquisitionFailures ||
    (acquisition !== undefined &&
      (pair.recipe.linkedAdmission || pair.recipe.steps[0].archiveWatch))
      ? diagnoseRecipeReplay(pair.binding, pair.recipe, ordered)
      : undefined;
  if (
    preview &&
    (declaredChild
      ? !declaredChildCollectionMatches(pair, inputs, preview, acquisitionFailures ?? [])
      : acquisitionFailures && !matchesFailedSteps(acquisitionFailures, preview))
  )
    throw new Error("Invalid acquisition failures");
  const shared = {
    engine: RECIPE_DIAGNOSTICS_ENGINE,
    pairSha256: recipePairSha256(pair),
    expiresAt,
  };
  const manifest =
    acquisition === undefined
      ? manifestV1.parse({ version: 1, ...shared, documents: ordered.map(describe) })
      : manifestV2.parse({
          version: 2,
          ...shared,
          documents: describeAcquisition(
            ordered,
            acquisition,
            routes,
            pair.binding.entryFetchPath === undefined
              ? undefined
              : recipeEntryFetchUrl(pair.binding),
          ),
          ...(acquisitionFailures && { acquisitionFailures }),
          ...(preview &&
            pair.recipe.linkedAdmission && {
              linkedAdmission: describeLinkedAdmission(preview),
            }),
          ...(preview?.archiveWatch && { archiveWatch: preview.archiveWatch }),
        });
  if (requiresDirectProof && !directTransportMatches(manifest))
    throw new Error("Declared capture transport proof is invalid");
  if (manifest.version === 2 && !recipeAcquisitionMatches(pair.binding, manifest))
    throw new Error("Declared capture transport proof is invalid");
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

/** Bind the executable revision to the exact direct inputs even when the program fails. */
function prepareProgramResult(
  payload: string,
  outcome: ProgramCaptureOutcome,
  hasVerification: boolean,
) {
  const capture = readCapturedProgramResult(payload);
  if (
    !capture ||
    Boolean(capture.verification) !== (hasVerification && capture.result.status === "parsed") ||
    !programResultMatches(capture.result, outcome)
  )
    throw new Error("Invalid executable recipe result or outcome");
  return {
    ...capture,
    descriptor: { bytes: Buffer.byteLength(payload, "utf8"), sha256: sha256Text(payload), outcome },
  };
}

function programResultMatches(result: RecipeProgramResult, outcome: ProgramCaptureOutcome) {
  if (result.status === "failed")
    return outcome.status === "failed" && outcome.reason === result.reason;
  if (outcome.status === "candidate") {
    const candidate = result.value.candidate;
    return !!candidate && typeof candidate === "object" && !Array.isArray(candidate);
  }
  if (outcome.status === "lineup")
    return outcome.dateSelector === programLineupDateSelector(result.value);
  if (outcome.status === "lineupCards") {
    const proposal = readProgramCardLineupProposal(result.value);
    return !!proposal && outcome.dateSelector === proposal.sourceProof.locators?.dateSelector;
  }
  if (outcome.status === "dates") {
    const interval = programDateInterval(result.value);
    return (
      interval?.startDate === outcome.startDate &&
      interval.endDate === outcome.endDate &&
      interval.primaryStatement === outcome.primaryStatement
    );
  }
  return (
    programLineupFailureReason.safeParse(outcome.reason).success ||
    programDateFailureReason.safeParse(outcome.reason).success ||
    outcome.reason === "programCandidateEvidenceUnproven"
  );
}

export function prepareProgramCaptureSet(
  bindingInput: unknown,
  recipeInput: unknown,
  captures: readonly Capture[],
  expiresAt: string,
  acquisition: readonly CaptureAcquisition[],
  program?: { payload: string; outcome: ProgramCaptureOutcome },
  chainProof?: ProgramHtmlChainProof,
) {
  const binding = recipeBinding.parse(bindingInput);
  const recipe = recipeProgram.parse(recipeInput);
  const input = prepareProgramCaptureInput(binding, captures, chainProof);
  const ordered = input.documents.map(({ url, format, observedAt, body }) => ({
    url,
    format,
    observedAt,
    body,
  }));
  const preparedResult =
    program &&
    prepareProgramResult(program.payload, program.outcome, recipe.verification !== undefined);
  if (
    binding.pageSequence &&
    ordered.some(
      ({ url }, i) => acquisition[i]?.requestedUrl !== (i ? url : recipeEntryFetchUrl(binding)),
    )
  )
    throw new Error("Missing or out-of-order page receipts");
  const manifest = programManifest.parse({
    version: 3,
    engine: recipe.engine,
    pairSha256: sha256Text(JSON.stringify({ binding, recipe })),
    programSha256: sha256Text(recipe.source),
    programResult: preparedResult?.descriptor,
    linkedHtml: input.linkedHtml,
    ...(binding.pageSequence && { pageSequence: true }),
    expiresAt,
    documents: describeAcquisition(
      ordered,
      acquisition,
      new Map(ordered.map(({ url }) => [url, { maxBytes: programDocumentMaxBytes(binding, url) }])),
      binding.entryFetchPath === undefined ? undefined : recipeEntryFetchUrl(binding),
    ),
  });
  if (
    !directTransportMatches(manifest, binding.ticketSupplement?.url) ||
    ((binding.linkedHtml ||
      binding.pageSequence ||
      binding.ticketSupplement ||
      binding.linkedHtmlChain ||
      binding.entryMaxBytes ||
      binding.registeredFetchUrl) &&
      !programAcquisitionMatches(
        binding,
        manifest.documents,
        manifest.linkedHtml,
        manifest.pageSequence,
      )) ||
    manifest.documents.some((doc) => doc.observedAt >= expiresAt)
  )
    throw new Error("Invalid executable recipe transport or capture expiry");
  return {
    manifest,
    sha256: sha256Text(JSON.stringify(manifest)),
    captures: ordered,
    programResult: preparedResult?.result,
    ...(preparedResult?.verification && { verificationResult: preparedResult.verification }),
  };
}

export function programAcquisitionMatches(
  binding: RecipeBinding,
  documents: z.infer<typeof programManifest>["documents"],
  linkedHtml?: ProgramHtmlDiscovery,
  pageSequence?: true,
) {
  if (binding.pageSequence || pageSequence !== undefined) {
    const inventory = inventoryRoute(binding.pageSequence);
    return (
      !!binding.pageSequence &&
      pageSequence === true &&
      !linkedHtml &&
      validNativeProgramCount(binding, documents.length) &&
      (!inventory || documents.at(-1)?.url === inventory.url) &&
      documents.every(
        (doc) =>
          (inventory?.url === doc.url) === (doc.acquisition.contentType === inventoryMediaType),
      ) &&
      documents[0].url === binding.origin + binding.entryPath &&
      documents[0].acquisition.requestedUrl === recipeEntryFetchUrl(binding) &&
      logoOrderMatches(
        binding.origin,
        binding.pageSequence.routes,
        documents.map((doc) => doc.url),
      ) &&
      documents.slice(1).every((doc) => {
        const { routes } = binding.pageSequence!;
        const logo = pageLogo(routes, doc.url);
        return (
          pageFormat(binding.origin, routes, doc.url) === doc.format &&
          logo?.sha256 === doc.acquisition.logo?.sha256 &&
          (!logo || doc.sha256 === sha256Text(logoProjection(doc.url, logo.sha256)))
        );
      }) &&
      sequenceReceiptsMatch(documents)
    );
  }
  const tickets = ticketDocumentRoutes(binding);
  if (tickets)
    return (
      !linkedHtml &&
      documents.length === tickets.length &&
      documents.every(
        ({ url, format, acquisition, observedAt, maxBytes }, index) =>
          url === tickets[index].url &&
          format === tickets[index].format &&
          maxBytes === undefined &&
          acquisition.requestedUrl === tickets[index].requestedUrl &&
          acquisition.finalUrl === acquisition.requestedUrl &&
          acquisition.contentType !== null &&
          supportsPageFormat(acquisition.contentType, format, url) &&
          (index === 0 || documents[index - 1].observedAt <= observedAt),
      )
    );
  if (binding.linkedHtmlChain) {
    const { first, second } = binding.linkedHtmlChain;
    if (!linkedHtml || linkedHtml.length !== 2) return false;
    const [intermediate, child] = linkedHtml;
    return (
      intermediate.outcome === "approved" &&
      child.outcome === "approved" &&
      intermediate.role === first.role &&
      child.role === second.role &&
      intermediate.url === binding.origin + first.targetPath &&
      Boolean(chainedProgramHtmlTargetPath(binding, child.url)) &&
      linkedHtmlTransportMatches(binding, documents, [
        binding.origin + binding.entryPath,
        intermediate.url,
        child.url,
      ])
    );
  }
  if (binding.linkedHtml) {
    const urls = programHtmlUrls(binding, linkedHtml);
    return !!urls && linkedHtmlTransportMatches(binding, documents, urls);
  }
  if (linkedHtml) return false;
  const routes = programDocumentRoutes(binding);
  const seen = new Set<string>();
  const expected = new Map(
    routes.map(({ stepId, url }) => [url, stepId === "entry" ? recipeEntryFetchUrl(binding) : url]),
  );
  const linkedUrl = binding.linkedText && binding.origin + binding.linkedText.documentPath;
  return (
    (!linkedUrl || documents.length === 2) &&
    documents.every(({ url, format, acquisition, maxBytes }) => {
      const isLinkedText = url === linkedUrl;
      if (binding.registeredFetchUrl && (format !== "html" || acquisition.contentType === null))
        return false;
      if ((format === "text") !== isLinkedText) return false;
      if (maxBytes !== binding.entryMaxBytes) return false;
      if (seen.has(url) || expected.get(url) !== acquisition.requestedUrl) return false;
      seen.add(url);
      return true;
    }) &&
    seen.has(routes[0].url)
  );
}

function linkedHtmlTransportMatches(
  binding: RecipeBinding,
  documents: z.infer<typeof programManifest>["documents"],
  urls: readonly string[],
) {
  return (
    documents.length === urls.length &&
    documents.every(
      (doc, index) =>
        doc.format === "html" &&
        doc.maxBytes === programDocumentMaxBytes(binding, doc.url) &&
        doc.url === urls[index] &&
        doc.acquisition.requestedUrl === (index === 0 ? recipeEntryFetchUrl(binding) : doc.url) &&
        doc.acquisition.contentType !== null &&
        (index === 0 || documents[index - 1].observedAt <= doc.observedAt),
    )
  );
}

export function verifySealedProgramCaptures(
  bindingInput: unknown,
  recipeInput: unknown,
  expectedSha256: string,
  storedManifest: unknown,
  storedCaptures: readonly unknown[],
  now: string,
  storedProgramResult?: string,
  chainProof?: ProgramHtmlChainProof,
) {
  if (!digest.safeParse(expectedSha256).success || !captureTimestamp.safeParse(now).success)
    return { status: "invalid" as const };
  if (storedManifest === null)
    return { status: "unavailable" as const, reason: "missingManifest" as const };
  const manifest = readSealedRecipeManifest(storedManifest, expectedSha256);
  if (
    !manifest ||
    manifest.version !== 3 ||
    manifest.documents.some(({ observedAt }) => observedAt > now)
  )
    return { status: "invalid" as const };
  const binding = recipeBinding.safeParse(bindingInput);
  const recipe = recipeProgram.safeParse(recipeInput);
  if (
    !binding.success ||
    !recipe.success ||
    sha256Text(JSON.stringify({ binding: binding.data, recipe: recipe.data })) !==
      manifest.pairSha256 ||
    sha256Text(recipe.data.source) !== manifest.programSha256 ||
    !programAcquisitionMatches(
      binding.data,
      manifest.documents,
      manifest.linkedHtml,
      manifest.pageSequence,
    )
  )
    return { status: "invalid" as const };
  if (now >= manifest.expiresAt)
    return { status: "unavailable" as const, reason: "expired" as const };

  const expected = new Map(manifest.documents.map((doc) => [doc.url, doc]));
  const actual = new Map<string, Capture>();
  for (const payload of storedCaptures) {
    const parsed = parseProgramCapture(binding.data, payload);
    if (!parsed.success) return { status: "invalid" as const };
    const capture = parsed.data;
    if (manifest.pageSequence && manifest.documents[actual.size]?.url !== capture.url)
      return { status: "invalid" as const };
    const doc = expected.get(capture.url);
    if (!doc || actual.has(capture.url)) return { status: "invalid" as const };
    const descriptor = describe(capture);
    if (
      descriptor.format !== doc.format ||
      descriptor.bytes !== doc.bytes ||
      descriptor.observedAt !== doc.observedAt ||
      descriptor.sha256 !== doc.sha256
    )
      return { status: "invalid" as const };
    actual.set(capture.url, capture);
  }
  if (actual.size !== expected.size)
    return { status: "unavailable" as const, reason: "missingDocument" as const };
  const expectedResult = manifest.programResult;
  if (expectedResult && storedProgramResult === undefined)
    return { status: "unavailable" as const, reason: "missingDocument" as const };
  if (!expectedResult && storedProgramResult !== undefined) return { status: "invalid" as const };
  try {
    const replay = prepareProgramCaptureSet(
      binding.data,
      recipe.data,
      manifest.documents.map(({ url }) => actual.get(url)!),
      manifest.expiresAt,
      manifest.documents.map(({ acquisition }) => acquisition),
      expectedResult && storedProgramResult !== undefined
        ? { payload: storedProgramResult, outcome: expectedResult.outcome }
        : undefined,
      chainProof,
    );
    return expectedSha256 === replay.sha256
      ? {
          status: "verified" as const,
          programSha256: manifest.programSha256,
          captures: replay.captures,
          ...(expectedResult &&
            replay.programResult && {
              programResult: replay.programResult,
              programOutcome: expectedResult.outcome,
              ...(replay.verificationResult && { verificationResult: replay.verificationResult }),
            }),
        }
      : { status: "invalid" as const };
  } catch {
    return { status: "invalid" as const };
  }
}

/** Reprove ordered discovery from retained bodies before trusting a chained manifest. */
export async function verifyRetainedProgramCaptures(
  binding: unknown,
  recipe: unknown,
  manifestSha256: string,
  manifest: NonNullable<ReturnType<typeof readSealedRecipeManifest>>,
  captures: readonly Capture[],
  now: string,
  programPayload?: string,
) {
  let chainProof: ProgramHtmlChainProof | undefined;
  const parsed = recipeBinding.safeParse(binding);
  if (
    parsed.success &&
    (parsed.data.linkedHtmlChain || parsed.data.pageSequence || selectedProgramLink(parsed.data)) &&
    captures.length === manifest.documents.length
  ) {
    if (parsed.data.pageSequence) {
      if (
        manifest.version !== 3 ||
        !manifest.pageSequence ||
        !captureTimestamp.safeParse(now).success
      )
        return { status: "invalid" as const };
      if (now >= manifest.expiresAt)
        return { status: "unavailable" as const, reason: "expired" as const };
    }
    // Payload rows can arrive in any order. Replay discovery against the recorded order.
    const byUrl = new Map(captures.map((capture) => [capture.url, capture]));
    const ordered = manifest.documents.map(({ url }) => byUrl.get(url));
    try {
      chainProof = await proveProgramHtmlChainCaptures(binding, ordered);
    } catch {
      return { status: "invalid" as const };
    }
  }
  const verified = verifySealedProgramCaptures(
    binding,
    recipe,
    manifestSha256,
    manifest,
    captures,
    now,
    programPayload,
    chainProof,
  );
  return verified.status === "verified"
    ? { ...verified, ...(chainProof && { chainProof }) }
    : verified;
}

/** Read only after obtaining the expected digest from the trusted run record. */
export function readSealedRecipeManifest(storedManifest: unknown, expectedSha256: string) {
  if (
    storedManifest &&
    typeof storedManifest === "object" &&
    "pageSequence" in storedManifest &&
    storedManifest.pageSequence === true &&
    "documents" in storedManifest &&
    Array.isArray(storedManifest.documents) &&
    Array.isArray(storedManifest.documents[0])
  ) {
    const pages = storedPages.safeParse(storedManifest.documents);
    if (!pages.success) return null;
    storedManifest = { ...storedManifest, documents: pages.data };
  }
  const manifest = manifestSchema.safeParse(storedManifest);
  return manifest.success && sha256Text(JSON.stringify(manifest.data)) === expectedSha256
    ? manifest.data
    : null;
}

export function recipePairSha256({ binding, recipe }: Pair) {
  return sha256Text(JSON.stringify({ binding, recipe }));
}

export function readSealedRecipePair(binding: unknown, recipe: unknown, pairSha256: string) {
  try {
    const pair = validateRecipePair(binding, recipe);
    return pairSha256 === recipePairSha256(pair) ? pair : null;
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
  if (!manifest || manifest.version === 3) return { status: "invalid" };
  const pair = readSealedRecipePair(binding, recipe, manifest.pairSha256);
  if (!pair) return { status: "invalid" };
  const declaredChild = pair.recipe.steps[1]?.access.kind === "declared";
  const extendedEntry = recipeStepByteLimit(pair.recipe.steps[0]) > MAX_DOCUMENT_BYTES;
  if ((declaredChild || extendedEntry) && !directTransportMatches(manifest))
    return { status: "invalid" };
  if (manifest.version === 2 && !recipeAcquisitionMatches(pair.binding, manifest))
    return { status: "invalid" };

  const { documents, expiresAt } = manifest;
  if (now >= expiresAt) return { status: "unavailable", reason: "expired" };
  const routes = allowedRoutes(pair);
  const expected = new Map(documents.map((doc) => [doc.url, doc]));
  if (
    expected.size !== documents.length ||
    documents.some((doc) => {
      const route = routes.get(doc.url);
      const maxBytes = "maxBytes" in doc ? doc.maxBytes : undefined;
      return (
        !route ||
        route.format !== doc.format ||
        doc.bytes > route.maxBytes ||
        (maxBytes ?? MAX_DOCUMENT_BYTES) !== route.maxBytes ||
        doc.observedAt > now
      );
    })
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
  if (
    declaredChild
      ? !declaredChildCollectionMatches(pair, inputs, preview, acquisitionFailures ?? [])
      : acquisitionFailures && !matchesFailedSteps(acquisitionFailures, preview)
  ) {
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
import { readProgramCardLineupProposal } from "../recipe-program/card-lineup-evidence.ts";

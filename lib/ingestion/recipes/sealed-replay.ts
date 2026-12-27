import { z } from "zod";
import { PROGRAM_INPUT_BYTES, PROGRAM_PAGE_BYTES } from "../program-budgets.ts";
import { inventoryMediaType, inventoryRoute } from "./inventory-document.ts";
import {
  pageFormat,
  pageLogo,
  logoProjection,
  logoOrderMatches,
  publicPagePin,
} from "../public-page-route.mjs";
import { readProgramCardLineupProposal } from "../recipe-program/card-lineup-evidence.ts";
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
import {
  captureAcquisition,
  captureIdentity,
  captureTimestamp,
  programCaptureFormat,
  sha256Text,
  supportsCaptureFormat,
  supportsPageFormat,
  type Capture,
  type CaptureAcquisition,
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
import {
  programByteDeclaration,
  MAX_DOCUMENTS,
  selectedProgramLink,
  recipeBinding,
  recipeEntryFetchUrl,
  recipeProgram,
  type RecipeBinding,
} from "./schema.ts";

const digest = z.string().regex(/^[0-9a-f]{64}$/);
function sameOriginDirectCapture(url: string, requestedUrl: string) {
  const destination = URL.parse(requestedUrl);
  return (
    destination?.protocol === "https:" &&
    destination.origin === URL.parse(url)?.origin &&
    destination.origin + destination.pathname === requestedUrl
  );
}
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
const acquiredProgramDocument = captureIdentity
  .extend({
    format: programCaptureFormat,
    bytes: z.int().nonnegative().max(PROGRAM_PAGE_BYTES),
    sha256: digest,
    acquisition: captureAcquisition,
    maxBytes: programByteDeclaration.optional(),
  })
  .refine(({ url, acquisition, maxBytes, format }) => {
    const { requestedUrl, finalUrl } = acquisition;
    if ((maxBytes !== undefined && format !== "html") || requestedUrl !== finalUrl) return false;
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

// The stored digest covers this key order. Versions 1 and 2 are retired and stay unread.
const programDescriptors = z
  .strictObject({
    version: z.literal(3),
    engine: z.literal(RECIPE_PROGRAM_ENGINE),
    pairSha256: digest,
    expiresAt: captureTimestamp,
    documents: z
      .array(z.unknown())
      .min(1)
      .max(MAX_SEQUENCE_PAGES)
      .pipe(z.array(acquiredProgramDocument)),
    programSha256: digest,
    programResult: programResultDescriptor.optional(),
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
type Manifest = z.infer<typeof programManifest>;

// The optional last slot holds a logo receipt or the physical entry URL. Old tuples
// expand unchanged. The digest always covers the expanded v3 descriptors.
const storedPage = z
  .tuple([
    z.int().positive().max(SEQUENCE_PAGE_BYTES),
    captureIdentity.shape.url,
    programCaptureFormat,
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

export function captureStorageManifest(manifest: Manifest) {
  return manifest.pageSequence ? compactPages(manifest) : manifest;
}

function directTransportMatches(manifest: Manifest, supplementUrl?: string) {
  if (manifest.pageSequence) return sequenceReceiptsMatch(manifest.documents);
  return manifest.documents.every(
    ({ format, url, acquisition: { contentType } }) =>
      contentType === null ||
      (url === supplementUrl
        ? supportsPageFormat(contentType, format, url)
        : supportsCaptureFormat(contentType, format)),
  );
}

function describe({ url, format, observedAt, body }: Capture) {
  return { url, format, observedAt, bytes: Buffer.byteLength(body), sha256: sha256Text(body) };
}

function describeAcquisition(
  captures: Capture[],
  acquisition: readonly CaptureAcquisition[],
  binding: RecipeBinding,
) {
  if (acquisition.length !== captures.length)
    throw new Error("Missing capture acquisition receipts");
  const byUrl = new Map(acquisition.map((receipt) => [receipt.requestedUrl, receipt]));
  return captures.map((capture, index) => {
    const maxBytes = programDocumentMaxBytes(binding, capture.url);
    return {
      ...describe(capture),
      acquisition: byUrl.get(
        index === 0 && binding.entryFetchPath !== undefined
          ? recipeEntryFetchUrl(binding)
          : capture.url,
      ),
      ...(maxBytes !== undefined && { maxBytes }),
    };
  });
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
    documents: describeAcquisition(ordered, acquisition, binding),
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
  documents: Manifest["documents"],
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
  documents: Manifest["documents"],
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
  if (!manifest || manifest.documents.some(({ observedAt }) => observedAt > now))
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
  manifest: Manifest,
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
      if (!manifest.pageSequence || !captureTimestamp.safeParse(now).success)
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

/** Read a program capture only after obtaining the expected digest from the trusted run record. */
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
  const manifest = programManifest.safeParse(storedManifest);
  return manifest.success && sha256Text(JSON.stringify(manifest.data)) === expectedSha256
    ? manifest.data
    : null;
}

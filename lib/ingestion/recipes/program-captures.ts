import { load } from "cheerio";
import { recipeProgramDeadline } from "../recipe-program/runner.ts";
import { collectSequence, isJsonDocument, sequenceDocuments } from "./program-page-sequence.ts";
import {
  captureInput,
  chainedHtmlCaptures,
  programCaptureInputFor,
  sha256Text,
  type Capture,
} from "./capture.ts";
import {
  discoverProgramHtmlChainLink,
  discoverLiveProgramHtmlChildren,
  discoverProgramHtmlChildren,
  provesProgramHtmlChainLink,
  type ProgramHtmlDiscovery,
} from "./program-html-links.ts";
import { RecipeReplayError } from "./replay.ts";
import {
  optionalProgramHtml,
  selectedProgramLink,
  recipeBinding,
  recipeEntryFetchUrl,
  type RecipeBinding,
} from "./schema.ts";

/** Ordered public inputs pinned by the reviewed source pair. The checkout link is never a request. */
export function ticketDocumentRoutes(binding: RecipeBinding) {
  const supplement = binding.ticketSupplement;
  if (!supplement) return;
  const { primary, role, url, format } = supplement;
  const html = (stepId: string, path: string) => ({
    stepId,
    format: "html" as const,
    url: binding.origin + path,
    requestedUrl: binding.origin + path,
  });
  return [
    { ...html("entry", binding.entryPath), requestedUrl: recipeEntryFetchUrl(binding) },
    ...(primary ? [html(primary.role, primary.targetPath)] : []),
    { stepId: role, format, url, requestedUrl: url },
  ];
}

/** Match parser input against the immutable registered binding. */
export function programCaptureInput(
  binding: RecipeBinding,
  captures: readonly Capture[],
  chainProof?: ProgramHtmlChainProof,
) {
  const { editionYear, documents } = prepareProgramCaptureInput(binding, captures, chainProof);
  return { editionYear, documents };
}

const chainProofSignature = Symbol("ProgramHtmlChainProof");
export type ProgramHtmlChainProof = {
  readonly [chainProofSignature]: string;
};

function chainSignature(binding: RecipeBinding, captures: readonly Capture[]) {
  const evidence = captures.map(({ url, format, observedAt, body }) => ({
    url,
    format,
    observedAt,
    sha256: sha256Text(body),
  }));
  return sha256Text(JSON.stringify({ binding, evidence }));
}

/** Re-run the stored chooser on exact captured bytes before trusting supplied or retained lineage. */
export async function proveProgramHtmlChainCaptures(
  bindingInput: unknown,
  captures: readonly unknown[],
): Promise<ProgramHtmlChainProof> {
  const binding = recipeBinding.parse(bindingInput);
  if (binding.pageSequence) {
    if (!validNativeProgramCount(binding, captures.length))
      throw new RecipeReplayError("Invalid executable page count");
    const snapshot = captures.map((capture) => captureInput.parse(capture));
    const ordered = await collectSequence(
      binding,
      snapshot[0],
      async (_, index) => snapshot[index],
      recipeProgramDeadline(),
    );
    if (!ordered || ordered.length !== snapshot.length)
      throw new RecipeReplayError("Executable recipe cannot prove its ordered pages");
    return Object.freeze({ [chainProofSignature]: chainSignature(binding, ordered) });
  }
  if (selectedProgramLink(binding)) {
    const invalid = () =>
      new RecipeReplayError("Executable recipe cannot prove the selected HTML link");
    if (captures.length < 1 || captures.length > 2) throw invalid();
    const documents = captures.map((capture) => {
      const parsed = captureInput.safeParse(capture);
      if (!parsed.success || parsed.data.format !== "html" || !parsed.data.body.trim())
        throw invalid();
      return parsed.data;
    });
    const [entry, child] = documents;
    const result = await discoverLiveProgramHtmlChildren(binding, entry);
    if (result.status !== "proved") throw invalid();
    const [role] = result.roles;
    if (
      role.outcome === "approved"
        ? role.url !== child?.url || child.observedAt < entry.observedAt
        : child
    )
      throw invalid();
    return Object.freeze({ [chainProofSignature]: chainSignature(binding, documents) });
  }
  const chain = binding.linkedHtmlChain;
  if (!chain || captures.length !== 3)
    throw new RecipeReplayError("Executable recipe needs exactly three chained HTML captures");
  const parsed = chainedHtmlCaptures.safeParse(captures);
  if (!parsed.success)
    throw new RecipeReplayError("Executable recipe received an invalid chained HTML capture");
  const documents = parsed.data;
  const [entry, first, second] = documents;
  if (
    documents.some((doc) => doc.format !== "html" || !doc.body.trim()) ||
    entry.url !== binding.origin + binding.entryPath ||
    first.url !== binding.origin + chain.first.targetPath ||
    entry.observedAt > first.observedAt ||
    first.observedAt > second.observedAt ||
    second.url === first.url ||
    !provesProgramHtmlChainLink(binding, entry, first.url) ||
    (await discoverProgramHtmlChainLink(binding, first)) !== second.url
  )
    throw new RecipeReplayError("Executable recipe cannot prove its chained HTML routes");
  return Object.freeze({ [chainProofSignature]: chainSignature(binding, documents) });
}

export function prepareProgramCaptureInput(
  binding: RecipeBinding,
  captures: readonly Capture[],
  chainProof?: ProgramHtmlChainProof,
) {
  const { editionYear } = binding;
  if (binding.pageSequence) {
    if (
      !chainProof ||
      chainProof[chainProofSignature] !== chainSignature(recipeBinding.parse(binding), captures)
    )
      throw new RecipeReplayError("Executable recipe needs exact page discovery proof");
    return { editionYear, documents: sequenceDocuments(captures) };
  }
  const tickets = ticketDocumentRoutes(binding);
  if (tickets) {
    if (tickets.length !== captures.length)
      throw new RecipeReplayError("Incomplete ticket supplement");
    const documents = tickets.map(({ stepId, url, format }, index) => {
      const parsed = parseProgramCapture(binding, captures[index]);
      if (
        !parsed.success ||
        parsed.data.url !== url ||
        parsed.data.format !== format ||
        !parsed.data.body.trim() ||
        (format === "json" && url.endsWith(".js") && !isJsonDocument(parsed.data.body)) ||
        (index && parsed.data.observedAt < captures[index - 1].observedAt)
      )
        throw new RecipeReplayError("Invalid ticket supplement document");
      return { ...parsed.data, stepId };
    });
    return { editionYear, documents, linkedHtml: undefined };
  }
  if (binding.linkedHtmlChain) {
    const snapshot = recipeBinding.parse(binding);
    const chain = snapshot.linkedHtmlChain;
    if (
      !chain ||
      captures.length !== 3 ||
      !chainProof ||
      chainProof[chainProofSignature] !== chainSignature(snapshot, captures)
    )
      throw new RecipeReplayError("Executable recipe needs exact chained HTML discovery proof");
    const { first: firstLink, second: secondLink } = chain;
    const roles = ["entry", firstLink.role, secondLink.role];
    const documents = captures.map((capture, index) => ({ ...capture, stepId: roles[index] }));
    const [, first, second] = documents;
    const linkedHtml: ProgramHtmlDiscovery = [
      { role: first.stepId, outcome: "approved", url: first.url },
      { role: second.stepId, outcome: "approved", url: second.url },
    ];
    return { editionYear: snapshot.editionYear, documents, linkedHtml };
  }
  const routes = programDocumentRoutes(binding);
  const allowed = new Set(routes.map(({ url }) => url));
  const byUrl = new Map<string, Capture>();
  if (binding.linkedHtml && captures.length > binding.linkedHtml.children.length + 1)
    throw new RecipeReplayError(
      "Executable recipe received more linked HTML captures than its roles",
    );
  for (const capture of captures) {
    const { success, data } = parseProgramCapture(binding, capture);
    if (
      !success ||
      (!binding.linkedHtml && !allowed.has(data.url)) ||
      byUrl.has(data.url) ||
      (!binding.linkedText && data.format === "text") ||
      (programDocumentMaxBytes(binding, data.url) !== undefined && data.format !== "html")
    )
      throw new RecipeReplayError(
        "Executable recipe received an unauthorized or duplicate capture",
      );
    byUrl.set(data.url, data);
  }
  const entry = byUrl.get(routes[0].url);
  if (!entry) throw new RecipeReplayError("Executable recipe needs the exact entry capture");
  if (binding.linkedHtml) {
    if (
      selectedProgramLink(binding) &&
      (!chainProof ||
        chainProof[chainProofSignature] !== chainSignature(recipeBinding.parse(binding), captures))
    )
      throw new RecipeReplayError("Executable recipe needs exact stored link discovery proof");
    const discovery = discoverProgramHtmlChildren(binding, entry, captures[1]?.url ?? null);
    if (discovery.status !== "proved")
      throw new RecipeReplayError("Executable recipe cannot prove its linked HTML routes");
    const documents = [{ ...entry, stepId: "entry" }];
    for (const role of discovery.roles) {
      if (role.outcome === "absent") continue;
      const capture = byUrl.get(role.url);
      if (
        !capture ||
        capture.format !== "html" ||
        !capture.body.trim() ||
        capture.observedAt < documents.at(-1)!.observedAt
      )
        throw new RecipeReplayError(
          "Executable recipe needs all approved linked HTML captures in order",
        );
      documents.push({ ...capture, stepId: role.role });
    }
    if (documents.length !== byUrl.size)
      throw new RecipeReplayError("Executable recipe received an unapproved linked HTML capture");
    return { editionYear, documents, linkedHtml: discovery.roles };
  }
  const documents = routes.flatMap(({ url, stepId }) => {
    const capture = byUrl.get(url);
    return capture ? [{ ...capture, stepId }] : [];
  });
  if (binding.linkedText) {
    const [parent, child] = documents;
    if (
      !parent ||
      !child ||
      child.format !== "text" ||
      !child.body.trim() ||
      parent.observedAt > child.observedAt ||
      !provesLinkedTextRoute(binding, parent)
    )
      throw new RecipeReplayError("Executable recipe needs the exact linked text capture");
  }
  return { editionYear, documents };
}

export function programDocumentMaxBytes(binding: RecipeBinding, url: unknown) {
  const child = requiredProgramHtmlChild(binding);
  if (child && url === binding.origin + child.targetPath) return child.maxBytes;
  return binding.entryMaxBytes;
}

export function requiredProgramHtmlChild(binding: RecipeBinding) {
  const child = binding.linkedHtml?.children[0];
  return child?.kind === "requiredDocument" ? child : undefined;
}

/** Maximum captured count. Optional holes must also match the complete, sealed discovery vector. */
export function nativeProgramDocumentCount(binding: RecipeBinding) {
  if (binding.pageSequence) return undefined;
  if (binding.ticketSupplement) return binding.ticketSupplement.primary ? 3 : 2;
  if (binding.linkedHtmlChain) return 3;
  if (binding.linkedHtml) return binding.linkedHtml.children.length + 1;
  if (binding.linkedText) return 2;
  if (binding.documentPaths.length === 1) return 1;
}

export function validNativeProgramCount(binding: RecipeBinding, count: number) {
  if (binding.pageSequence)
    return Number.isInteger(count) && count > 0 && count <= binding.pageSequence.maxPages;
  const maximum = nativeProgramDocumentCount(binding);
  return (
    maximum !== undefined &&
    count > 0 &&
    (count === maximum || (!!optionalProgramHtml(binding) && count < maximum))
  );
}

export function parseProgramCapture(binding: RecipeBinding, value: unknown) {
  const url = value && typeof value === "object" && "url" in value ? value.url : undefined;
  return programCaptureInputFor(programDocumentMaxBytes(binding, url)).safeParse(value);
}

export function programDocumentRoutes({ origin, entryPath, documentPaths }: RecipeBinding) {
  const paths = [entryPath, ...documentPaths.filter((path) => path !== entryPath)];
  return paths.map((path, index) => ({
    url: origin + path,
    stepId: index === 0 ? "entry" : `document-${index}`,
  }));
}

/** An exact root-relative or absolute active module link from the approved parent. */
export function provesLinkedTextRoute(binding: RecipeBinding, parent: Capture) {
  const { linkedText, origin, entryPath } = binding;
  if (!linkedText || parent.format !== "html" || parent.url !== origin + entryPath) return false;
  const html = load(parent.body);
  const scripts = html(linkedText.selector);
  const target = scripts.attr("src");
  return (
    !html("base[href]").length &&
    scripts.length === 1 &&
    scripts.is('script[type="module"][src]') &&
    !!scripts.closest("head, body").length &&
    !scripts.closest("template, noscript").length &&
    scripts.attr("crossorigin")?.trim().toLowerCase() !== "use-credentials" &&
    (target === linkedText.documentPath || target === origin + linkedText.documentPath)
  );
}

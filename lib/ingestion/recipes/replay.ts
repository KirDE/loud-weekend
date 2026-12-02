import { createHash } from "node:crypto";
import { load } from "cheerio";
import {
  MAX_DOCUMENT_BYTES,
  MAX_DOCUMENTS,
  MAX_FIELD_VALUES,
  validateRecipePair,
} from "./schema.ts";
import type { RecipeStep } from "./schema.ts";

type Capture = {
  url: string;
  body: string;
  format: "html" | "json";
  observedAt: string;
};

type Document = {
  capture: Capture;
  html?: ReturnType<typeof load>;
  json?: unknown;
  hash: string;
};

type Evidence = { url: string; observedAt: string; documentSha256: string; stepId: string };
type Observation<T> = { value: T; evidence: Evidence };
type Reader = RecipeStep["edition"];

function jsonDocument(input: string): unknown {
  try {
    return JSON.parse(input) as unknown;
  } catch {
    throw new Error("Invalid captured JSON");
  }
}

function openDocument(capture: Capture): Document {
  const hash = createHash("sha256").update(capture.body).digest("hex");
  return capture.format === "html"
    ? { capture, hash, html: load(capture.body) }
    : { capture, hash, json: jsonDocument(capture.body) };
}

function readPath(root: unknown, path: (string | number)[]): unknown {
  for (const key of path) {
    if (
      root === null ||
      typeof root !== "object" ||
      Array.isArray(root) !== (typeof key === "number") ||
      !Object.hasOwn(root, key)
    )
      return undefined;
    root = (root as Record<string | number, unknown>)[key];
  }
  return root;
}

function readValues(doc: Document, reader: Reader): unknown[] {
  if (reader.kind === "html") {
    const html = doc.html;
    if (!html) throw new Error("Missing HTML");
    const matches = html(reader.selector);
    if (matches.length > MAX_FIELD_VALUES) throw new Error("Too many field matches");
    return matches.toArray().map((node) => html(node).text());
  }
  let root = doc.json;
  if (reader.kind === "jsonLd") {
    const blocks = doc.html?.('script[type="application/ld+json"]');
    if (blocks?.length !== 1) throw new Error("Missing or ambiguous JSON-LD");
    root = jsonDocument(blocks.text());
  }
  const value = readPath(root, reader.path);
  return Array.isArray(value) ? value : [value];
}

function textValues(doc: Document, reader: Reader, limit: number): string[] {
  const raw = readValues(doc, reader);
  if (!raw.length || raw.length > limit) throw new Error("Missing or ambiguous field evidence");
  return raw.map((value) => {
    if (typeof value !== "string" && typeof value !== "number")
      throw new Error("Invalid field evidence");
    const normalized = String(value).normalize("NFC").replace(/\s+/gu, " ").trim();
    if (!normalized || normalized.length > 200 || /\p{Cc}/u.test(normalized)) {
      throw new Error("Invalid field evidence");
    }
    return normalized;
  });
}

function linkedUrl(parent: Document, selector: string, expected: string): string {
  const html = parent.html;
  const matches = html?.(selector);
  if (!html || matches?.length !== 1 || !matches.is("a[href]"))
    throw new Error("Missing or ambiguous document link");
  const href = matches.attr("href");
  if (href === expected) return expected;
  if (href !== new URL(expected).pathname) {
    throw new Error("Document link differs from authorized destination");
  }
  // Root-relative evidence is only supported when the capture URL is the document base.
  if (html("base[href]").length)
    throw new Error("Relative links with an explicit document base are unsupported");
  return expected;
}

function validateCapture(capture: Capture, allowed: ReadonlySet<string>) {
  if (
    !allowed.has(capture.url) ||
    !["html", "json"].includes(capture.format) ||
    typeof capture.body !== "string" ||
    Buffer.byteLength(capture.body) > MAX_DOCUMENT_BYTES ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(capture.observedAt) ||
    !Number.isFinite(Date.parse(capture.observedAt)) ||
    new Date(capture.observedAt).toISOString() !== capture.observedAt
  )
    throw new Error("Invalid captured document");
}

/** Candidate preview only: no HTTP, persistence, approval, publication, or provider capability. */
export function replayRecipe(
  bindingInput: unknown,
  recipeInput: unknown,
  captures: readonly Capture[],
) {
  const { binding, recipe } = validateRecipePair(bindingInput, recipeInput);
  const allowed = new Set(binding.documentPaths.map((path) => binding.origin + path));
  if (captures.length !== recipe.steps.length || captures.length > MAX_DOCUMENTS) {
    throw new Error("Unexpected captured document count");
  }
  const input = new Map<string, Capture>();
  for (const capture of captures) {
    validateCapture(capture, allowed);
    if (input.has(capture.url)) throw new Error("Duplicate captured document");
    input.set(capture.url, capture);
  }
  const docs = new Map<string, Document>();
  const documents: Evidence[] = [];
  const observations: { lineup?: Observation<string[]>; organizerName?: Observation<string> } = {};
  for (const step of recipe.steps) {
    const access = step.access;
    let url = binding.origin + binding.entryPath;
    if (access.kind === "link") {
      const parent = docs.get(access.from);
      if (!parent) throw new Error("Missing discovery document");
      url = linkedUrl(parent, access.selector, binding.origin + access.targetPath);
    }
    const capture = input.get(url);
    if (!capture || capture.format !== step.format)
      throw new Error("Missing authorized captured document");
    const doc = openDocument(capture);
    docs.set(step.id, doc);
    const [year] = textValues(doc, step.edition, 1);
    if (year !== String(binding.editionYear)) throw new Error("Wrong edition evidence");
    const evidence = {
      url,
      observedAt: capture.observedAt,
      documentSha256: doc.hash,
      stepId: step.id,
    };
    documents.push(evidence);
    if (step.fields.lineup) {
      const values = textValues(doc, step.fields.lineup, MAX_FIELD_VALUES);
      observations.lineup = { value: [...new Set(values)], evidence };
    }
    if (step.fields.organizerName) {
      const [value] = textValues(doc, step.fields.organizerName, 1);
      observations.organizerName = { value, evidence };
    }
  }
  return {
    bindingId: binding.bindingId,
    bindingRevision: binding.revision,
    recipeId: recipe.recipeId,
    recipeRevision: recipe.revision,
    editionYear: binding.editionYear,
    documents,
    observations,
  };
}

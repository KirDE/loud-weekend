import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { z } from "zod";
import { browserPreload } from "./browser-preload.ts";
import {
  DECLARED_PROGRAM_BYTES,
  isProgramDeclaration,
  programPageLimit,
  PROGRAM_INPUT_BYTES,
} from "../program-budgets.ts";
import {
  programDocumentMaxBytes,
  requiredProgramHtmlChild,
  type RecipeBinding,
} from "../recipes/schema.ts";
import { logoProjection, pageFormat, pageLogo } from "../public-page-route.mjs";
import {
  isRecipeProgramSource,
  MAX_SEQUENCE_PAGES,
  PROGRAM_WALL_MS,
  SEQUENCE_PAGE_BYTES,
  SEQUENCE_BODY_BYTES,
  programFailure,
  type RecipeProgramInput,
  type RecipeProgramResult,
} from "./protocol.ts";

export {
  MAX_SEQUENCE_PAGES,
  SEQUENCE_PAGE_BYTES,
  SEQUENCE_BODY_BYTES,
  MAX_RECIPE_PROGRAM_BYTES,
  MAX_RECIPE_PROGRAM_OUTPUT_BYTES,
  RECIPE_PROGRAM_ENGINE,
  type RecipeProgramInput,
  type RecipeProgramObject,
  type RecipeProgramResult,
} from "./protocol.ts";

const MAX_ACTIVE_PROGRAMS = 4;
let activePrograms = 0;

const document = z.strictObject({
  stepId: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
  url: z
    .string()
    .max(2048)
    .pipe(z.url({ protocol: /^https$/ })),
  format: z.enum(["html", "json", "text"]),
  observedAt: z.iso.datetime({ precision: 3 }),
  body: z.string().max(DECLARED_PROGRAM_BYTES),
});
const programInput = z.strictObject({
  editionYear: z.int().min(1900).max(9999),
  documents: z.array(document).min(1).max(4),
});
const sequenceInput = programInput.extend({
  documents: z
    .array(
      document.extend({
        format: z.enum(["html", "json"]),
        body: z.string().max(SEQUENCE_PAGE_BYTES),
      }),
    )
    .min(1)
    .max(MAX_SEQUENCE_PAGES),
});

/** The parser receives ordered, distinct captures. This check grants no network authority. */
export function runPageSequenceProgram(
  source: string,
  input: RecipeProgramInput,
  deadline?: number,
) {
  return runProgram(source, input, deadline, true);
}

export function runnerForBinding(binding: RecipeBinding): typeof runRecipeProgram {
  return (source, input, deadline) =>
    runProgram(source, input, deadline, !!binding.pageSequence, binding);
}

/** Execute one immutable, self-contained script with exact captured input and no guest host bridge. */
export function runRecipeProgram(source: string, input: RecipeProgramInput, deadline?: number) {
  return runProgram(source, input, deadline, false);
}

async function runProgram(
  source: string,
  input: RecipeProgramInput,
  deadline: number | undefined,
  sequence: boolean,
  binding?: RecipeBinding,
): Promise<RecipeProgramResult> {
  if (!isRecipeProgramSource(source)) return programFailure("invalidProgram");
  if (
    !Array.isArray(input?.documents) ||
    input.documents.length > (sequence ? MAX_SEQUENCE_PAGES : 4)
  )
    return programFailure("invalidInput");
  const parsed = (sequence ? sequenceInput : programInput).safeParse(input);
  if (!parsed.success) return programFailure("invalidInput");
  const seen = new Set<string>();
  let bytes = 0;
  const { documents } = parsed.data;
  for (const [index, { body, stepId, url, observedAt }] of documents.entries()) {
    const size = Buffer.byteLength(body);
    const declared = !sequence && binding ? programDocumentMaxBytes(binding, url) : undefined;
    const identity = sequence ? url : stepId;
    if (
      size === 0 ||
      size > programPageLimit(declared) ||
      (declared !== undefined &&
        (!isProgramDeclaration(declared) ||
          documents[index].format !== "html" ||
          (binding?.entryMaxBytes !== undefined
            ? stepId !== "entry" || documents.length !== 1
            : !binding || stepId !== requiredProgramHtmlChild(binding)?.role))) ||
      !body.isWellFormed() ||
      seen.has(identity)
    )
      return programFailure("invalidInput");
    if (sequence) {
      const target = new URL(url);
      const logo = binding?.pageSequence && pageLogo(binding.pageSequence.routes, url);
      if (
        stepId !== (index ? "page-" + index : "entry") ||
        (binding?.pageSequence
          ? index === 0
            ? url !== binding.origin + binding.entryPath
            : pageFormat(binding.origin, binding.pageSequence.routes, url) !==
              documents[index].format
          : target.origin !== new URL(documents[0].url).origin) ||
        (logo &&
          (!seen.has(binding!.origin + logo.parentPath) ||
            body !== logoProjection(url, logo.sha256))) ||
        target.origin + target.pathname + target.search !== url ||
        (index && observedAt < documents[index - 1].observedAt)
      )
        return programFailure("invalidInput");
    }
    seen.add(identity);
    bytes += size;
    if (bytes > (sequence ? SEQUENCE_BODY_BYTES : PROGRAM_INPUT_BYTES))
      return programFailure("invalidInput");
  }
  if (activePrograms >= MAX_ACTIVE_PROGRAMS) return programFailure("resourceLimit");
  activePrograms++;
  try {
    const compatibility = await browserPreload();
    const remaining = deadline === undefined ? PROGRAM_WALL_MS : deadline - performance.now();
    const timeout = Math.floor(Math.min(remaining, PROGRAM_WALL_MS));
    if (!(timeout > 0)) return programFailure("resourceLimit");
    return await execute(
      source,
      compatibility,
      JSON.stringify(parsed.data),
      Date.parse(parsed.data.documents[0].observedAt),
      timeout,
    );
  } catch {
    return programFailure("executionFailed");
  } finally {
    activePrograms--;
  }
}

export const recipeProgramDeadline = () => performance.now() + PROGRAM_WALL_MS;

async function execute(
  source: string,
  compatibility: string,
  input: string,
  observedAt: number,
  timeout: number,
): Promise<RecipeProgramResult> {
  let child: ChildProcess;
  try {
    const entry = join(process.cwd(), "lib/ingestion/recipe-program/worker.ts");
    child = spawn(process.execPath, ["--max-old-space-size=64", "--max-semi-space-size=8", entry], {
      env: { TZ: "UTC", NODE_ENV: "production" },
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      serialization: "advanced",
      windowsHide: true,
    });
  } catch {
    return programFailure("executionFailed");
  }
  const closed = new Promise<void>((resolve) => child.once("close", resolve));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<RecipeProgramResult>((resolve) => {
      timer = setTimeout(() => resolve(programFailure("resourceLimit")), timeout);
      child.once("message", (result: RecipeProgramResult) => resolve(result));
      child.once("error", () => resolve(programFailure("executionFailed")));
      child.once("exit", () => resolve(programFailure("executionFailed")));
      child.send({ source, compatibility, input, observedAt }, (error) => {
        if (error) resolve(programFailure("executionFailed"));
      });
    });
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  }
}

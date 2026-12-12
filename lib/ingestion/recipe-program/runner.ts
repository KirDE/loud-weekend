import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { z } from "zod";
import { browserPreload } from "./browser-preload.ts";
import {
  isRecipeProgramSource,
  programFailure,
  type RecipeProgramInput,
  type RecipeProgramResult,
} from "./protocol.ts";

export {
  MAX_RECIPE_PROGRAM_BYTES,
  MAX_RECIPE_PROGRAM_OUTPUT_BYTES,
  RECIPE_PROGRAM_ENGINE,
  type RecipeProgramInput,
  type RecipeProgramObject,
  type RecipeProgramResult,
} from "./protocol.ts";

const MiB = 1024 * 1024;
const MAX_ACTIVE_PROGRAMS = 4;
const MAX_WALL_TIME_MS = 5_000;
let activePrograms = 0;

const document = z.strictObject({
  stepId: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
  url: z
    .string()
    .max(2048)
    .pipe(z.url({ protocol: /^https$/ })),
  format: z.enum(["html", "json", "text"]),
  observedAt: z.iso.datetime({ precision: 3 }),
  body: z.string().max(MiB),
});
const programInput = z.strictObject({
  editionYear: z.int().min(1900).max(9999),
  documents: z.array(document).min(1).max(4),
});

/** Execute one immutable, self-contained script with exact captured input and no guest host bridge. */
export async function runRecipeProgram(
  source: string,
  input: RecipeProgramInput,
  deadline?: number,
): Promise<RecipeProgramResult> {
  if (!isRecipeProgramSource(source)) return programFailure("invalidProgram");
  if (!Array.isArray(input?.documents) || input.documents.length > 4)
    return programFailure("invalidInput");
  const parsed = programInput.safeParse(input);
  if (!parsed.success) return programFailure("invalidInput");
  const seen = new Set<string>();
  let bytes = 0;
  for (const { body, stepId } of parsed.data.documents) {
    const size = Buffer.byteLength(body);
    if (size === 0 || size > MiB || !body.isWellFormed() || seen.has(stepId))
      return programFailure("invalidInput");
    seen.add(stepId);
    bytes += size;
  }
  if (bytes > 2 * MiB) return programFailure("invalidInput");
  if (activePrograms >= MAX_ACTIVE_PROGRAMS) return programFailure("resourceLimit");
  activePrograms++;
  try {
    const compatibility = await browserPreload();
    const timeout =
      deadline === undefined ? MAX_WALL_TIME_MS : Math.floor(deadline - performance.now());
    if (timeout <= 0) return programFailure("resourceLimit");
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

export const recipeProgramDeadline = () => performance.now() + MAX_WALL_TIME_MS;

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

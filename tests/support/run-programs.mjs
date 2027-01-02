import { runRecipeProgram } from "../../lib/ingestion/recipe-program/runner.ts";

// The runner refuses a fifth program at the same time with the reason "resourceLimit".
const ACTIVE_PROGRAMS = 4;

/** The results of all programs for one input, in the order of the programs. */
export async function runPrograms(sources, input) {
  const results = [];
  for (let start = 0; start < sources.length; start += ACTIVE_PROGRAMS) {
    const group = sources.slice(start, start + ACTIVE_PROGRAMS);
    results.push(...(await Promise.all(group.map((source) => runRecipeProgram(source, input)))));
  }
  return results;
}

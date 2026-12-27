import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { transform } from "esbuild";

const require = createRequire(import.meta.url);

/** Runs a real file below app/ with only the named imports replaced. */
export async function loadRoute(path, stubs) {
  const source = await readFile(new URL(`../../app/${path}`, import.meta.url), "utf8");
  const { code } = await transform(source, { loader: "tsx", jsx: "automatic", format: "cjs" });
  const module = { exports: {} };
  new Function("require", "module", "exports", code)(
    (id) => stubs[id] ?? require(id.replace("@/", "../../")),
    module,
    module.exports,
  );
  return module.exports;
}

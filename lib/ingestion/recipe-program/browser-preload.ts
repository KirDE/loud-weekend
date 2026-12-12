import { join } from "node:path";
import type { BuildOptions } from "esbuild";

const MAX_COMPATIBILITY_BYTES = 1024 * 1024;
let preload: Promise<string> | undefined;

/** Bundle only the engine's pinned browser libraries once per host process. */
export function browserPreload() {
  return (preload ??= buildPreload());
}

async function buildPreload() {
  const cwd = process.cwd();
  // Use native resolution from the release root inside both direct and bundled entry points.
  const { createRequire } = process.getBuiltinModule("node:module");
  const requireRuntime = createRequire(join(cwd, "package.json"));
  const { build } = requireRuntime("esbuild") as typeof import("esbuild");
  const importPath = (name: string) =>
    JSON.stringify(requireRuntime.resolve(name).replaceAll("\\", "/"));
  const bundle = async (contents: string, platform: BuildOptions["platform"]) => {
    const { outputFiles } = await build({
      bundle: true,
      minify: true,
      format: "iife",
      platform,
      write: false,
      tsconfigRaw: {},
      stdin: { contents, resolveDir: cwd },
    });
    return outputFiles[0].text;
  };
  // The neutral encoding build includes the pure fallback for VMs without Web encoding globals.
  const [encoding, browser] = await Promise.all([
    bundle(
      `import {TextDecoder,TextEncoder} from ${importPath("@exodus/bytes/encoding-lite.js")};
       Object.assign(globalThis,{TextDecoder,TextEncoder});`,
      "neutral",
    ),
    bundle(
      `import {load} from "cheerio";
       import {URL,URLSearchParams} from ${importPath("whatwg-url")};
       Object.assign(globalThis,{cheerio:Object.freeze({load}),URL,URLSearchParams});`,
      "browser",
    ),
  ]);
  const source = encoding + "\n" + browser;
  if (Buffer.byteLength(source) > MAX_COMPATIBILITY_BYTES)
    throw new Error("Recipe engine browser compatibility exceeds its size limit");
  return source;
}

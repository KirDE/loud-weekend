import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { transform } from "esbuild";
import * as adminPolicy from "../../lib/admin-policy.ts";
const require = createRequire(import.meta.url);
// Execute the actual Next handlers. Only session/database boundaries are injected;
// an unexpected import cannot silently reach another service.
export async function loadReviewRoute(kind, dependencies) {
  const source = await readFile(
    new URL(`../../app/api/admin/edition-lifecycle/${kind}/[id]/route.ts`, import.meta.url),
    "utf8",
  );
  const { code } = await transform(source, { loader: "ts", format: "cjs", target: "es2022" });
  const module = { exports: {} };
  new Function("require", "module", "exports", code)(
    (id) => {
      if (id === "zod") return require("zod");
      if (!Object.hasOwn(dependencies, id)) throw new Error(`Unexpected route dependency: ${id}`);
      return dependencies[id];
    },
    module,
    module.exports,
  );
  return module.exports;
}

// Real role and allowlist policy with the request's session readers injected.
export async function loadCurrentAdmin(currentUser) {
  const source = await readFile(new URL("../../lib/admin-access.ts", import.meta.url), "utf8");
  const { code } = await transform(source, { loader: "ts", format: "cjs", target: "es2022" });
  const module = { exports: {} };
  new Function("require", "module", "exports", code)(
    (id) => {
      if (id === "@/lib/auth") return { currentUser };
      if (id === "@/lib/admin-operator-access") return { currentOperatorAdmin: async () => null };
      if (id === "@/lib/admin-policy") return adminPolicy;
      throw new Error(`Unexpected auth dependency: ${id}`);
    },
    module,
    module.exports,
  );
  return module.exports.currentAdmin;
}

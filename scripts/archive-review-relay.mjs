import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { executeArchiveRequest, readArchiveRequest } from "./archive-review-command.mjs";

export function relayArchiveRequest(request, launch) {
  return executeArchiveRequest(
    process.execPath,
    [
      fileURLToPath(new URL("./admin-operator.mjs", import.meta.url)),
      "POST",
      "/api/admin/importer-recipes/",
    ],
    request,
    launch,
    3,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv.length !== 2) throw new Error("Unexpected archive relay arguments");
    const timer = setTimeout(() => {
      process.stdin.destroy(new Error("Archive review input timed out"));
    }, 5_000);
    const request = await readArchiveRequest(process.stdin).finally(() => clearTimeout(timer));
    console.log(JSON.stringify(relayArchiveRequest(request)));
  } catch {
    console.error("Archive review request rejected or temporarily unavailable");
    process.exitCode = 1;
  }
}

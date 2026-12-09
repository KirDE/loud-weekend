import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { executeAdmissionRequest, readAdmissionRequest } from "./admission-review-command.mjs";

export function relayAdmissionRequest(request, launch) {
  return executeAdmissionRequest(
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
    if (process.argv.length !== 2) throw new Error("Unexpected admission relay arguments");
    const timer = setTimeout(() => {
      process.stdin.destroy(new Error("Admission review input timed out"));
    }, 5_000);
    const request = await readAdmissionRequest(process.stdin).finally(() => clearTimeout(timer));
    console.log(JSON.stringify(relayAdmissionRequest(request)));
  } catch {
    console.error("Admission review request rejected or temporarily unavailable");
    process.exitCode = 1;
  }
}

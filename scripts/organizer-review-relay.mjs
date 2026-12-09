import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { executeOrganizerRequest, readOrganizerRequest } from "./organizer-review-command.mjs";

export function relayOrganizerRequest(request, launch) {
  return executeOrganizerRequest(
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
    if (process.argv.length !== 2) throw new Error("Unexpected organizer relay arguments");
    const timer = setTimeout(() => {
      process.stdin.destroy(new Error("Organizer review input timed out"));
    }, 5_000);
    const request = await readOrganizerRequest(process.stdin).finally(() => clearTimeout(timer));
    console.log(JSON.stringify(relayOrganizerRequest(request)));
  } catch {
    console.error("Organizer review request rejected or temporarily unavailable");
    process.exitCode = 1;
  }
}

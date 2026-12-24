import { readFile } from "node:fs/promises";

export const dynamic = "force-dynamic";

// The daily job writes this time only at the end of a complete run. A failed or missing run therefore shows
// two hours after it was due.
const maximumAgeMs = 26 * 60 * 60 * 1000;
const productionStateFile = "/opt/festival-radar/shared/public-health/database-backup-state.json";

export async function GET() {
  try {
    const path = process.env.DATABASE_BACKUP_STATE_FILE ?? productionStateFile;
    // Without this hint the build traces the whole project for this path and copies it into the release.
    const state = await readFile(/* turbopackIgnore: true */ path, "utf8");
    const { takenAt } = JSON.parse(state) as { takenAt: string };
    const ageMs = Date.now() - Date.parse(takenAt);
    const healthy = ageMs <= maximumAgeMs;
    return Response.json(
      { status: healthy ? "ok" : "stale", takenAt, ageSeconds: Math.round(ageMs / 1000) },
      { status: healthy ? 200 : 503 },
    );
  } catch {
    return Response.json({ status: "missing" }, { status: 503 });
  }
}

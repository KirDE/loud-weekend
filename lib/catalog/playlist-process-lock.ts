import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import path from "node:path";

const takenCode = 75;

/** Held through durable provider acknowledgement. Null if another process has the lock. */
async function acquireLock(name: string) {
  const directory = path.join(
    process.env.APP_ROOT ?? "/opt/festival-radar",
    "shared/collection-jobs/playlists",
  );
  await mkdir(directory, { recursive: true, mode: 0o750 });
  const holder = spawn(
    "flock",
    [
      "--exclusive",
      "--nonblock",
      `--conflict-exit-code=${takenCode}`,
      path.join(directory, name),
      "sh",
      "-c",
      'printf "LOCKED\\n"; cat >/dev/null',
    ],
    { stdio: ["pipe", "pipe", "ignore"] },
  );
  holder.stdin.on("error", () => {
    /* An exited lock holder cannot accept stdin. */
  });
  const exited = new Promise<void>((resolve) => holder.once("close", () => resolve()));
  try {
    const taken = await new Promise<boolean>((resolve, reject) => {
      let output = "";
      const timeout = setTimeout(() => {
        holder.kill();
        reject(new Error("Playlist lock unavailable"));
      }, 5000);
      const cleanup = () => clearTimeout(timeout);
      holder.once("error", () => {
        cleanup();
        reject(new Error("Playlist lock unavailable"));
      });
      holder.once("close", (code) => {
        cleanup();
        if (code === takenCode) resolve(true);
        else reject(new Error("Playlist lock unavailable"));
      });
      holder.stdout.on("data", (chunk) => {
        output += chunk.toString();
        if (output === "LOCKED\n") {
          cleanup();
          resolve(false);
        } else if (output.length > 16) {
          cleanup();
          holder.kill();
          reject(new Error("Invalid playlist lock response"));
        }
      });
    });
    if (taken) return null;
  } catch (error) {
    holder.stdin.end();
    throw error;
  }
  return async () => {
    holder.stdin.end();
    await exited;
  };
}

export async function acquireProviderProcessLock(provider: "spotify" | "youtube_music") {
  return acquireLock(`refresh-${provider}.lock`);
}

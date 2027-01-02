// test-suite: runtime
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { acquireProviderProcessLock } from "../lib/catalog/playlist-process-lock.ts";
test("a provider has one worker at a time, and a lock that cannot be opened is a failure", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "provider-lock-"));
  const previous = process.env.APP_ROOT;
  process.env.APP_ROOT = root;
  let spotify, youtube;
  try {
    spotify = await acquireProviderProcessLock("spotify");
    youtube = await acquireProviderProcessLock("youtube_music");
    assert.equal(await acquireProviderProcessLock("spotify"), null);
    await youtube();
    youtube = undefined;
    await spotify();
    spotify = undefined;
    const lock = path.join(root, "shared/collection-jobs/playlists/refresh-spotify.lock");
    await rm(lock);
    await symlink("missing/lock", lock);
    await assert.rejects(acquireProviderProcessLock("spotify"), /unavailable/);
  } finally {
    await youtube?.();
    await spotify?.();
    if (previous === undefined) delete process.env.APP_ROOT;
    else process.env.APP_ROOT = previous;
    await rm(root, { recursive: true, force: true });
  }
});

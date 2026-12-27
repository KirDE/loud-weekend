// test-suite: artist-enrichment
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";

const moduleUrl = new URL("../scripts/enrich-artists.mjs", import.meta.url);

test("artist enrichment script exposes operational safety controls", async () => {
  const source = await readFile(moduleUrl, "utf8");
  assert.match(source, /1100/);
  assert.match(source, /multiple_exact_matches/);
  assert.match(source, /manualReview/);
  assert.match(source, /claimOperationalState/);
  assert.match(source, /store.save/);
  assert.doesNotMatch(source, /data\/|writeFile|rename/);
  assert.doesNotMatch(source, /client.secret|api.key/i);
});

test("a busy provider gets more attempts at the distance that it names", async (t) => {
  const { send } = await import(moduleUrl);
  const refused = (headers) => new Response(null, { status: 503, headers });
  const request = async (answers) => {
    const waits = [];
    const { mock } = t.mock.method(globalThis, "fetch", async () => answers.shift());
    const { status } = await send("https://provider.example.test/", async (ms) => waits.push(ms))
      .catch(({ message }) => ({ status: message }))
      .finally(() => mock.restore());
    return { status, waits };
  };
  const busy = (count) => Array.from({ length: count }, () => refused({ "retry-after": "1" }));
  assert.deepEqual(await request([...busy(9), new Response()]), {
    status: 200,
    waits: Array(9).fill(1100),
  });
  assert.equal((await request(busy(11))).status, "musicbrainz_http_503");
  assert.deepEqual(await request(Array.from({ length: 5 }, () => refused())), {
    status: "musicbrainz_http_503",
    waits: [2000, 4000, 8000],
  });
  // A busy answer gives other failures no more attempts.
  const failures = Array.from({ length: 5 }, () => new Response(null, { status: 500 }));
  assert.deepEqual(await request([...busy(1), ...failures]), {
    status: "musicbrainz_http_500",
    waits: [1100, 2000, 4000, 8000],
  });
  // A wait of more than a minute belongs to a later run.
  assert.deepEqual((await request([refused({ "retry-after": "61" })])).waits, []);
});

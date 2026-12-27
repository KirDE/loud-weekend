import assert from "node:assert/strict";
import test from "node:test";
import { rosterNameConflicts } from "../lib/ingestion/recipes/roster-name-conflicts.ts";
import { eventPrompt } from "../lib/ingestion/import-event-instructions.ts";
import { executeDateRequest } from "../scripts/date-review-command.mjs";

const artist = (id, name, options = {}) => ({
  id,
  name,
  slug: id,
  aliases: [],
  identityState: "LINKED",
  ...options,
});
const artists = [
  artist("known-act", "Known Act"),
  artist("twin-one", "Twin", { aliases: ["Shared Name"] }),
  artist("twin-two", "Other Twin", { aliases: ["Shared Name"] }),
  artist("undecided", "Undecided", { identityState: "AMBIGUOUS" }),
  artist("synthetic-act-feat-guest", "Synthetic Act Feat. Guest"),
];

test("each credit without a unique owner names the artists in its way", () => {
  const { nameConflictCount, nameConflicts } = rosterNameConflicts(
    [
      "KNOWN ACT",
      "Brand New Act",
      "Shared Name",
      "Undecided",
      "SYNTHETIC ACT FEAT GUEST",
      "Brand-New Act",
      "Пример",
      "???",
    ],
    artists,
  );
  assert.equal(nameConflictCount, 5);
  assert.deepEqual(nameConflicts, [
    {
      name: "Shared Name",
      artists: [
        { id: "twin-one", name: "Twin" },
        { id: "twin-two", name: "Other Twin" },
      ],
    },
    { name: "Undecided", artists: [{ id: "undecided", name: "Undecided" }] },
    {
      name: "SYNTHETIC ACT FEAT GUEST",
      artists: [{ id: "synthetic-act-feat-guest", name: "Synthetic Act Feat. Guest" }],
    },
    // Two new names of one bill would get the same catalogue address.
    { name: "Brand-New Act", artists: [{ id: null, name: "Brand New Act" }] },
    // No catalogue address can be formed from this name.
    { name: "???", artists: [] },
  ]);
  assert.deepEqual(rosterNameConflicts(["Known Act", "Brand New Act"], artists), {
    nameConflictCount: 0,
    nameConflicts: [],
  });
});

const digest = "a".repeat(64);
const uuid = "00000000-0000-4000-8000-000000000001";
const event = (decision) => ({
  kind: "recipe",
  profile: "candidate",
  notice: "review",
  decision,
  eventId: digest,
  sourceId: "source",
  attemptId: uuid,
  candidateId: "candidate",
  editionId: "edition",
  captureId: uuid,
  generation: 1,
  manifestSha256: digest,
});
const inspect = (decision, status, body) =>
  executeDateRequest(
    "node",
    [],
    { operation: "inspectProgramCandidateEvent", event: event(decision) },
    () => ({ status, stdout: JSON.stringify(body) }),
    3,
  );

test("the review client carries bounded conflicts for a refusal and for the earlier hold", () => {
  const names = Array.from({ length: 12 }, (_, index) => `Synthetic\u0007 Act ${index}`);
  const owned = names.map((name, index) => artist("owner-" + index, name, { slug: "x" + index }));
  const conflicts = rosterNameConflicts(names, [
    ...owned,
    ...owned.map((entry) => ({ ...entry, id: entry.id + "-b" })),
  ]);
  assert.equal(conflicts.nameConflictCount, 12);
  assert.equal(conflicts.nameConflicts.length, 8);
  const refusal = { status: "blocked", reason: "artistNameConflict", ...conflicts };
  const hold = {
    status: "ready",
    reason: "unresolvedCandidate",
    decisionSha256: digest,
    editionYear: 2027,
    revision: 1,
    warningCount: 0,
    warnings: [],
    planSha256: digest,
    changeCount: 12,
    reasonCount: 1,
    reviewReasons: ["Review required"],
    ...conflicts,
  };
  assert.deepEqual(inspect("pageRosterAdditions", 3, { ...refusal, private: "x" }), refusal);
  assert.deepEqual(inspect("completeCandidateHold", 0, { ...hold, private: "x" }), hold);
  for (const change of [
    { nameConflictCount: 1 },
    { nameConflicts: [] },
    { nameConflicts: [{ name: "Act\n", artists: [] }] },
    { nameConflicts: [{ name: "Act", artists: [{ id: "not an id", name: "Act" }] }] },
    { nameConflicts: [{ name: "Act", artists: [{ name: "Act" }] }] },
  ]) {
    assert.throws(() => inspect("pageRosterAdditions", 3, { ...refusal, ...change }));
    assert.throws(() => inspect("completeCandidateHold", 0, { ...hold, ...change }));
  }
  for (const decision of ["pageRosterAdditions", "completeCandidateHold"])
    assert.match(eventPrompt(event(decision), "/fixture/runbook.md"), /nameConflicts entry/);
});

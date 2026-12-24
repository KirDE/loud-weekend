import assert from "node:assert/strict";
import test from "node:test";
import { planProgramCandidate } from "../lib/ingestion/recipes/program-candidate-plan.ts";
import { planProgramRosterAdditions } from "../lib/ingestion/recipes/program-roster-plan.ts";
import { recordsCompleteCandidateAuthority } from "../lib/ingestion/recipes/source-authority.ts";

const sourceUrl = "https://festival.example.test/edition/";
const articleUrl = "https://festival.example.test/news/announcement/";
const entryAt = "2026-12-10T01:00:00.001Z";
const articleAt = "2026-12-10T01:00:00.005Z";
const dates = { startDate: "2027-08-19", endDate: "2027-08-22" };
const policy = { announcementInterval: dates };
const candidateFields = ["lineup", "status", "ticketsUrl", "ticketStatus"];
const artists = ["Existing Headliner", "Existing Artist", "New Artist", "Another Artist"].map(
  (name, index) => ({
    id: "artist-" + index,
    slug: "artist-" + index,
    name,
    identityState: "LINKED",
    aliases: [],
  }),
);
const baseline = {
  editionId: "edition",
  festivalId: "festival-id",
  version: 4,
  year: 2027,
  ...dates,
  status: "PARTIAL",
  completeness: "PARTIAL",
  organizerName: null,
  organizerPublicationId: null,
  lineup: artists.slice(0, 2).map((artist, index) => ({
    artistId: artist.id,
    artist: { name: artist.name, aliases: artist.aliases },
    status: "ANNOUNCED",
    billing: index === 0 ? "HEADLINER" : "LINEUP",
    position: 0,
  })),
  tickets: { ticketStatus: "AVAILABLE", ticketsUrl: sourceUrl, provenanceSha256: "a".repeat(64) },
};

const refused = (reason) => ({ status: "blocked", reason });
const conflict = (name, ...owners) => ({
  ...refused("artistNameConflict"),
  nameConflictCount: 1,
  nameConflicts: [{ name, artists: owners.map(({ id, name }) => ({ id, name })) }],
});

function fixture({ identities = artists, newer = false, final = false } = {}) {
  const freshness = [];
  const tx = {
    festival: {
      findUnique: async () => ({
        slug: "example-festival",
        name: "Example Festival",
        country: "France",
        countryCode: "FR",
        officialUrl: sourceUrl,
        updatedAt: new Date(entryAt),
        genres: [],
      }),
    },
    artist: { findMany: async () => identities },
    festivalEdition: {
      findUnique: async () =>
        final
          ? { completeness: "COMPLETE", finalLineupFingerprint: "locked" }
          : { completeness: "PARTIAL", finalLineupFingerprint: null },
    },
    editionProvenance: {
      findFirst: async ({ where }) => {
        freshness.push(where);
        return newer ? { id: "newer" } : null;
      },
    },
  };
  return { tx, freshness };
}

function candidate({
  lineup = ["Existing Headliner", "Existing Artist"],
  ticketStatus = "available",
} = {}) {
  return {
    schemaVersion: 1,
    festivalSlug: "example-festival",
    sourceUrl,
    fetchedAt: entryAt,
    status: "partial",
    artistListMode: "additive",
    lineupScope: "announcement",
    observedEditionYears: [2027],
    lineup,
    ticketsUrl: sourceUrl,
    ticketStatus,
    warnings: [],
    ticketSupplement: { sourceUrl, ticketUrl: sourceUrl, editionYear: 2027 },
    evidence: candidateFields.map((field) => {
      const admission = field === "ticketsUrl" || field === "ticketStatus";
      return {
        field,
        adapter: "recipe-program",
        sourceUrl: admission ? sourceUrl : articleUrl,
        observedAt: admission ? entryAt : articleAt,
        contentHash: (admission ? "a" : "b").repeat(64),
        excerpt: "Verified " + field,
      };
    }),
  };
}

test("undated additions have a distinct verified scope without provider, admission or creation", () => {
  const fields = ["lineup", "status", "ticketsUrl"];
  const effects = ["publication", "manualReview", "otherNotifications"];
  for (const transport of ["composedDocuments", "directEntry"]) {
    const permits = (override = {}) => {
      const review = {
        fields,
        effects,
        transport,
        verificationSha256: "a".repeat(64),
        ...override,
      };
      return recordsCompleteCandidateAuthority(
        { review },
        review.fields,
        transport,
        "undatedAnnouncement",
      );
    };
    assert(permits());
    assert(permits({ fields: ["lineup", "status"] }));
    for (const extra of ["provider", "artistCreation", "dateMovedNotification"])
      assert(!permits({ effects: [...effects, extra] }));
    for (const extra of ["ticketStatus", "headliners", "startDate", "endDate"])
      assert(!permits({ fields: [...fields, extra] }));
    assert(!permits({ verificationSha256: undefined }));
  }
});

test("an undated announcement can only sign a pure addition to one existing owner", async () => {
  const {
    ticketStatus: _stock,
    ticketSupplement: _supplement,
    ticketsUrl: _navigation,
    ...observed
  } = candidate({ lineup: ["Existing Headliner", "New Artist"] });
  observed.evidence = observed.evidence.slice(0, 2);
  const sourceCredits = ["Existing Headliner", "New Artiss"];
  const undated = { sourceCredits };
  const { tx } = fixture();
  const plan = await planProgramCandidate(tx, baseline, observed, undated);
  assert.equal(plan.announcementDecision, "rosterAdditions");
  assert.equal(plan.result.publishable, false);
  const [change] = plan.result.changes;
  change.reviewRequired = true;
  const { additions } = await planProgramRosterAdditions(tx, baseline, plan);
  const [addition] = additions;
  assert.equal(addition.reviewedCredits[1].raw, sourceCredits[1]);
  assert.equal(addition.artists[0].id, artists[2].id);
  assert.equal(change.reviewRequired, true);
  for (const dates of [{ startDate: null }, { endDate: "2026-03-16" }])
    assert.deepEqual(
      await planProgramRosterAdditions(tx, { ...baseline, ...dates }, plan),
      refused("unsupportedRosterChange"),
    );
  const { reviewedCredits: _credits, ...ordinary } = plan;
  assert.deepEqual(
    await planProgramRosterAdditions(tx, baseline, ordinary),
    refused("unsupportedRosterChange"),
  );
  const unrelated = { ...artists[2], id: "unrelated" };
  const unproven = refused("candidateDecisionUnproven");
  for (const [identities, cause] of [
    [artists.slice(0, 2), unproven],
    [[...artists, unrelated], conflict("New Artist", artists[2], unrelated)],
    [[...artists, { ...artists[3], id: "other", aliases: [sourceCredits[1]] }], unproven],
    [
      artists.map((a) =>
        a.id === artists[2].id ? { ...a, name: "Renamed", aliases: [a.name] } : a,
      ),
      unproven,
    ],
  ]) {
    const blocked = fixture({ identities }).tx;
    const held = await planProgramCandidate(blocked, baseline, observed, undated);
    assert.equal(held.announcementDecision, "held");
    assert.deepEqual(await planProgramRosterAdditions(blocked, baseline, held), cause);
  }
});

test("approved sparse announcements retain both billing groups and propose ordered new lineup identities", async () => {
  const { tx, freshness } = fixture();
  const observed = candidate({ lineup: ["Another Artist", "Existing Headliner", "New Artist"] });
  const plan = await planProgramCandidate(tx, baseline, observed, policy);
  assert.equal(plan.status, "planned");
  assert.equal(plan.announcementDecision, "rosterAdditions");
  assert.equal(plan.result.publishable, false);
  assert.deepEqual(plan.notificationEvents, []);
  assert.deepEqual(
    plan.result.changes.map(({ field, kind, after }) => [field, kind, after]),
    [
      ["lineup", "artist_added", "Another Artist"],
      ["lineup", "artist_added", "New Artist"],
    ],
  );
  const { additions: added } = await planProgramRosterAdditions(tx, baseline, plan);
  assert.deepEqual(
    added.map(({ field, artists, evidence }) => ({
      field,
      ids: artists.map(({ id }) => id),
      source: evidence.sourceUrl,
      at: evidence.observedAt,
    })),
    [{ field: "lineup", ids: ["artist-3", "artist-2"], source: articleUrl, at: articleAt }],
  );
  assert.deepEqual(freshness[0].field.in, ["lineup"]);
  assert.equal(freshness[0].checkedAt.gt.toISOString(), articleAt);
  const after = {
    ...baseline,
    lineup: [
      ...baseline.lineup,
      ...added[0].artists.map((artist, position) => ({
        artistId: artist.id,
        artist: { name: artist.name, aliases: [] },
        billing: "LINEUP",
        position: position + 1,
        status: "ANNOUNCED",
      })),
    ],
  };
  const repeat = await planProgramCandidate(tx, after, observed, policy);
  assert.equal(repeat.announcementDecision, "unchanged");
  assert.deepEqual(repeat.result.changes, []);
  assert.deepEqual(repeat.notificationEvents, []);
});

test("only corroborated zero-owner credits can enter a signed creation decision", async () => {
  const labels = ["Unlisted Act", "New Artist", "Another Unlisted Act"];
  const observed = candidate({ lineup: labels });
  const creationEvidence = {
    role: "entry",
    sourceUrl,
    observedAt: entryAt,
    contentHash: "a".repeat(64),
    verificationSha256: "c".repeat(64),
    interval: dates,
    credits: labels.map((name, i) => ({ name, visibleIndex: i, performerIndex: 2 - i })),
  };
  const review = { ...policy, creationEvidence };
  const predict = async (tx, options = review, data = observed) =>
    planProgramRosterAdditions(
      tx,
      baseline,
      await planProgramCandidate(tx, baseline, data, options),
    );
  const { tx } = fixture();
  const { additions: proposals } = await predict(tx);
  assert.equal(proposals?.length, 1);
  const [proposal] = proposals;
  assert.deepEqual(proposal.artists, [
    { id: null, name: labels[0], ownerCount: 0 },
    { id: "artist-2", name: labels[1] },
    { id: null, name: labels[2], ownerCount: 0 },
  ]);
  assert.deepEqual(proposal.creationEvidence, creationEvidence);
  assert.deepEqual(await predict(tx, policy), refused("unsupportedRosterChange"));
  for (const credits of [creationEvidence.credits.toReversed(), creationEvidence.credits.slice(1)])
    assert.deepEqual(
      await predict(tx, { ...policy, creationEvidence: { ...creationEvidence, credits } }),
      refused("unsupportedRosterChange"),
    );
  assert.deepEqual(await predict(fixture({ final: true }).tx), refused("unsupportedRosterChange"));
  assert.deepEqual(await predict(fixture({ newer: true }).tx), refused("catalogueChanged"));
  const aliasOwner = {
    ...artists[2],
    id: "alias-owner",
    slug: "alias-owner",
    name: "Other",
    aliases: ["New Artist"],
  };
  const collision = { ...artists[2], id: "collision", slug: "unlisted-act", name: "Other" };
  for (const [extra, cause] of [
    [aliasOwner, conflict(labels[1], artists[2], aliasOwner)],
    [collision, conflict(labels[0], collision)],
  ]) {
    const conflicting = fixture({ identities: [...artists, extra] });
    assert.deepEqual(await predict(conflicting.tx), cause);
  }
});

test("pure ordinary admission uses the existing ticket plan and mixes never publish", async () => {
  const soldOut = candidate({ ticketStatus: "sold_out" });
  const { tx, freshness } = fixture();
  const plan = await planProgramCandidate(tx, baseline, soldOut, policy);
  assert.equal(plan.announcementDecision, "ordinaryAdmission");
  assert.equal(plan.result.publishable, true);
  assert.deepEqual(
    plan.result.changes.map(({ field, after }) => [field, after]),
    [["ticketStatus", "sold_out"]],
  );
  assert.deepEqual(
    plan.notificationEvents.map(({ type }) => type),
    ["TICKETS_SOLD_OUT"],
  );
  assert.equal(freshness[0].checkedAt.gt.toISOString(), entryAt);
  const unproven = refused("candidateDecisionUnproven");
  assert.deepEqual(await planProgramRosterAdditions(tx, baseline, plan), unproven);
  const sold = { ...baseline, tickets: { ...baseline.tickets, ticketStatus: "SOLD_OUT" } };
  const resumed = await planProgramCandidate(tx, sold, candidate(), policy);
  assert.equal(resumed.announcementDecision, "ordinaryAdmission");
  assert.deepEqual(
    resumed.notificationEvents.map(({ type }) => type),
    ["TICKETS_ON_SALE"],
  );
  const mixed = await planProgramCandidate(
    tx,
    baseline,
    candidate({ lineup: ["New Artist"], ticketStatus: "sold_out" }),
    policy,
  );
  assert.equal(mixed.announcementDecision, "held");
  assert.equal(mixed.result.publishable, false);
  assert.deepEqual(mixed.notificationEvents, []);
  assert.deepEqual(await planProgramRosterAdditions(tx, baseline, mixed), unproven);
});

test("independent article dates, exact roles and unambiguous existing identities fence both decisions", async () => {
  const { tx } = fixture();
  const good = candidate({ lineup: ["New Artist"] });
  const wrongRole = {
    ...good,
    evidence: good.evidence.map((item) =>
      item.field === "status" ? { ...item, sourceUrl } : item,
    ),
  };
  for (const [observed, reviewPolicy, catalogue] of [
    [good, { announcementInterval: null }, baseline],
    [good, policy, { ...baseline, endDate: "2027-08-21" }],
    [wrongRole, policy, baseline],
    [candidate({ ticketStatus: "unknown" }), policy, baseline],
    [good, policy, { ...baseline, status: "TBA" }],
  ]) {
    const plan = await planProgramCandidate(tx, catalogue, observed, reviewPolicy);
    assert.equal(plan.announcementDecision, "held");
    assert.equal(plan.result.publishable, false);
    assert.deepEqual(plan.notificationEvents, []);
  }
  const otherOwner = { ...artists[2], id: "other-owner" };
  for (const [blocked, cause] of [
    [fixture({ identities: artists.slice(0, 2) }), refused("unsupportedRosterChange")],
    [
      fixture({ identities: [...artists, otherOwner] }),
      conflict("New Artist", artists[2], otherOwner),
    ],
    [fixture({ newer: true }), refused("catalogueChanged")],
    [fixture({ final: true }), refused("unsupportedRosterChange")],
  ]) {
    const plan = await planProgramCandidate(blocked.tx, baseline, good, policy);
    assert.deepEqual(await planProgramRosterAdditions(blocked.tx, baseline, plan), cause);
  }
  const otherHeadliner = { ...artists[0], id: "other-headliner" };
  const shared = fixture({ identities: [...artists, otherHeadliner] }).tx;
  const ranked = { ...good, headliners: [otherHeadliner.name] };
  assert.deepEqual(
    await planProgramRosterAdditions(
      shared,
      baseline,
      await planProgramCandidate(shared, baseline, ranked, true),
    ),
    conflict(otherHeadliner.name, artists[0], otherHeadliner),
  );
  const staleTickets = fixture({ newer: true });
  const stale = await planProgramCandidate(
    staleTickets.tx,
    baseline,
    candidate({ ticketStatus: "sold_out" }),
    policy,
  );
  assert.equal(stale.announcementDecision, "held");
  assert.deepEqual(stale.notificationEvents, []);
});

test("only explicit composed authority covers partial announcements and ordinary admission", () => {
  const review = {
    transport: "composedDocuments",
    fields: ["lineup", "status", "ordinaryAdmission"],
    effects: ["publication", "manualReview", "otherNotifications"],
  };
  const approved = (value) =>
    recordsCompleteCandidateAuthority(
      { id: "approved", review: value },
      candidateFields,
      "composedDocuments",
      "partialAnnouncement",
    );
  assert.equal(approved(review), true);
  assert.equal(approved({ ...review, transport: "directEntry" }), false);
  assert.equal(
    approved({ ...review, fields: ["lineup", "status", "ticketsUrl", "ticketStatus"] }),
    false,
  );
  assert.equal(approved({ ...review, effects: [...review.effects, "provider"] }), false);
  assert.equal(approved({ ...review, effects: ["publication", "otherNotifications"] }), false);
  const explicit = {
    ...review,
    verificationSha256: "b".repeat(64),
    effects: [...review.effects, "artistCreation"],
  };
  const creation = (value) =>
    recordsCompleteCandidateAuthority(
      { id: "approved", review: value },
      candidateFields,
      "composedDocuments",
      "partialArtistCreation",
    );
  assert.equal(approved(explicit), false);
  assert.equal(creation(review), false);
  assert.equal(creation({ ...explicit, verificationSha256: undefined }), false);
  assert.equal(creation({ ...explicit, effects: [...explicit.effects, "provider"] }), false);
  assert.equal(creation(explicit), true);
});

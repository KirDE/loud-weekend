import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { evaluateCandidate } from "../lib/ingestion/policy.ts";
import { test } from "node:test";
import { parserSource as getFestivalSource } from "./support/parser-source.ts";
import { extractFestivalCandidate } from "../lib/ingestion/extract.ts";
import { planProgramCandidate } from "../lib/ingestion/recipes/program-candidate-plan.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";

const card = (slug, name, country, tier = "white") => `
  <a href="https://rockforpeople.cz/lineup/${slug}/" class="card card--lineup ${tier}" rel="bookmark">
    <div class="card__section"><h3>${name} <sup>${country}</sup></h3></div>
  </a>`;

const markup =
  '\n  <img src="https://rockforpeople.cz/wp-content/themes/rfp/' +
  'assets/img/date-topbar-2027.svg" alt="Rock for People 2027 d' +
  'atum">\n  ' +
  `${card("blink-182", "blink-182", "US", "yellow")}` +
  "\n  " +
  `${card("faith-no-more", "Faith No More", "US", "yellow")}` +
  "\n  " +
  `${card("architects", "Architects", "UK")}` +
  "\n  " +
  `${card("billy-talent", "Billy Talent", "CA")}` +
  "\n  " +
  `${card("killswitch-engage", "Killswitch Engage", "US")}` +
  "\n  " +
  `${card("motionless-in-white-2", "Motionless In White", "US")}` +
  "\n  " +
  `${card("napalm-death", "Napalm Death", "UK")}` +
  "\n  " +
  `${card("neck-deep", "Neck Deep", "UK")}` +
  "\n  " +
  `${card("beach-bunny", "Beach Bunny", "US")}` +
  "\n  " +
  `${card("blue-medusa", "Blue Medusa", "CA/US")}` +
  "\n  " +
  `${card("fat-dog", "Fat Dog", "UK")}` +
  "\n  " +
  `${card("from-ashes-to-new", "From Ashes To New", "US")}` +
  "\n  " +
  `${card("guilt-trip", "Guilt Trip", "UK")}` +
  "\n  " +
  `${card("holding-absence", "Holding Absence", "UK")}` +
  "\n  " +
  `${card("sleeping-with-sirens", "Sleeping With Sirens", "US")}` +
  "\n  " +
  `${card("static-x-2", "Static-X", "US")}` +
  "\n  " +
  `${card("wage-war", "Wage War", "US")}` +
  '\n  <a href="/lineup/ignored/" class="menu-item">Lineup</a>';

test("Rock for People extracts the edition-matched lineup and official billing tiers", () => {
  const source = getFestivalSource("rock-for-people");
  const candidate = extractFestivalCandidate(markup, source, "2026-09-30T08:40:00Z");
  assert.deepEqual(candidate.observedEditionYears, [2027]);
  assert.deepEqual(candidate.headliners, ["blink-182", "Faith No More"]);
  assert.deepEqual(candidate.lineup, [
    "Architects",
    "Billy Talent",
    "Killswitch Engage",
    "Motionless In White",
    "Napalm Death",
    "Neck Deep",
    "Beach Bunny",
    "Blue Medusa",
    "Fat Dog",
    "From Ashes To New",
    "Guilt Trip",
    "Holding Absence",
    "Sleeping With Sirens",
    "Static-X",
    "Wage War",
  ]);
  assert.equal(candidate.status, "partial");
  assert.deepEqual(candidate.warnings, []);
  assert.deepEqual(
    candidate.evidence.map(({ field }) => field),
    ["headliners", "lineup", "status"],
  );
});

test("Rock for People fails closed without an edition marker and both billing tiers", () => {
  const source = getFestivalSource("rock-for-people");
  for (const invalid of [
    markup.replaceAll("2027", "current"),
    markup.replaceAll("yellow", "white"),
  ]) {
    const candidate = extractFestivalCandidate(invalid, source, "2026-09-30T08:40:00Z");
    assert.deepEqual(candidate.evidence, []);
    assert.match(candidate.warnings[0], /found no trustworthy fields/);
  }
});

test("Rock for People records a mismatched edition marker for publication review", () => {
  const source = getFestivalSource("rock-for-people");
  const candidate = extractFestivalCandidate(
    markup.replaceAll("2027", "2026"),
    source,
    "2026-09-30T08:40:00Z",
  );
  assert.deepEqual(candidate.observedEditionYears, [2026]);
});

const currentCapture = readFileSync(
  new URL("./fixtures/official-markup/rfp-current-20261103.html", import.meta.url),
  "utf8",
);
const reviewed = JSON.parse(
  readFileSync(
    new URL("./fixtures/official-markup/rfp-reviewed-20261103.json", import.meta.url),
    "utf8",
  ),
);
const sourceUrl = "https://rockforpeople.cz/";
const extractCurrent = (html = currentCapture) =>
  extractFestivalCandidate(
    html,
    getFestivalSource("rock-for-people", { url: sourceUrl }),
    "2026-11-03T17:47:21Z",
  );
test("real November62-card partial announcement cannot remove the reviewed missing Neck Deep", () => {
  const saved = structuredClone(reviewed),
    c = extractCurrent(),
    r = evaluateCandidate(saved, c);
  assert.equal(c.headliners.length, 3);
  assert.equal(c.lineup.length, 59);
  assert.ok(!c.lineup.includes("Neck Deep"));
  assert.equal(c.artistListMode, "additive");
  assert.equal(c.lineupScope, "announcement");
  assert.equal(c.status, "partial");
  assert.ok(!r.changes.some((x) => x.kind.endsWith("_removed")));
  assert.equal(r.changes.filter((x) => x.kind === "headliner_added").length, 1);
  assert.equal(r.changes.filter((x) => x.kind === "artist_added").length, 45);
  assert.equal(r.publishable, true);
  assert.deepEqual(r.reviewReasons, []);
  assert.deepEqual(saved, reviewed);
  assert.ok(saved.lineup.includes("Neck Deep"));
});
test(
  "covered announcements are quiet even with omitted bookings; " +
    "future official additions publish but billing remains review" +
    "ed",
  () => {
    const c = extractCurrent();
    const full = {
      ...reviewed,
      headliners: c.headliners,
      lineup: [...c.lineup, "Neck Deep"],
      status: "confirmed",
    };
    const noop = evaluateCandidate(full, c);
    assert.deepEqual(noop.changes, []);
    assert.deepEqual(noop.reviewReasons, []);
    assert.equal(noop.publishable, false);
    const later = extractCurrent(
      currentCapture
        .replaceAll("Parkway Drive", "Later Headliner")
        .replaceAll("Evanescence", "Later Artist"),
    );
    const r = evaluateCandidate(full, later);
    assert.ok(!r.changes.some((x) => x.kind.endsWith("_removed")));
    assert.ok(r.changes.some((x) => x.after === "Later Headliner"));
    assert.ok(r.changes.some((x) => x.after === "Later Artist"));
    assert.equal(r.publishable, true);
    const promotion = {
      ...c,
      headliners: [...c.headliners, "Architects"],
      lineup: c.lineup.filter((x) => x !== "Architects"),
    };
    assert.equal(evaluateCandidate(full, promotion).publishable, false);
  },
);
test("partial card counts are dynamic, official origin is required and default removals stay reviewed", () => {
  for (const count of [1, 4, 9]) {
    const html =
      markup.slice(0, markup.indexOf("</a>") + 4) +
      Array.from({ length: count }, (_, i) => card("future-" + i, "Future Artist " + i, "UK")).join(
        "",
      );
    const c = extractCurrent(html);
    assert.equal(c.lineup.length, count);
    const r = evaluateCandidate(reviewed, c);
    assert.ok(!r.changes.some((x) => x.kind.endsWith("_removed")));
    assert.equal(r.publishable, true);
  }
  const invalid = extractCurrent(
    currentCapture.replaceAll(
      "https://rockforpeople.cz/lineup/",
      "https://foreign.example/lineup/",
    ),
  );
  assert.deepEqual(invalid.evidence, []);
  const c = extractCurrent();
  delete c.artistListMode;
  delete c.lineupScope;
  const r = evaluateCandidate(reviewed, c);
  assert.ok(
    r.changes.some(
      (x) => x.kind === "artist_removed" && x.before === "Neck Deep" && x.reviewRequired,
    ),
  );
  assert.equal(r.publishable, false);
  assert.ok(
    evaluateCandidate(
      reviewed,
      extractCurrent(currentCapture.replaceAll("2027", "2026")),
    ).reviewReasons.some((x) => x.includes("does not match catalogue edition")),
  );
});

test("RFP auto-publication retains provenance, edition and destructive-change gates", () => {
  const c = extractCurrent();
  for (const mutate of [
    (x) => {
      x.sourceUrl = "https://foreign.example/";
    },
    (x) => {
      x.evidence = x.evidence.filter((e) => e.field !== "lineup");
    },
    (x) => {
      x.evidence = x.evidence.map((e) => ({ ...e, sourceUrl: "https://foreign.example/" }));
    },
    (x) => {
      x.observedEditionYears = [2026];
    },
    (x) => {
      x.observedEditionYears = [];
    },
    (x) => {
      x.observedEditionYears = [2027, 2028];
    },
    (x) => {
      delete x.artistListMode;
    },
    (x) => {
      delete x.lineupScope;
    },
    (x) => {
      x.warnings.push("Unverified announcement coverage");
    },
    (x) => {
      x.startDate = "2027-06-01";
    },
  ]) {
    const invalid = structuredClone(c);
    mutate(invalid);
    assert.equal(
      evaluateCandidate({ ...reviewed, startDate: "2027-06-09" }, invalid).publishable,
      false,
    );
  }
  const normal = evaluateCandidate(reviewed, c);
  const accepted = {
    ...reviewed,
    headliners: [
      ...reviewed.headliners,
      ...normal.changes.filter((x) => x.kind === "headliner_added").map((x) => x.after),
    ],
    lineup: [
      ...reviewed.lineup,
      ...normal.changes.filter((x) => x.kind === "artist_added").map((x) => x.after),
    ],
  };
  assert.equal(accepted.headliners.length + accepted.lineup.length, 63);
  assert.ok(accepted.lineup.includes("Neck Deep"));
  const rerun = evaluateCandidate(accepted, c);
  assert.deepEqual(rerun.changes, []);
  assert.deepEqual(rerun.reviewReasons, []);
});

test("approved entry evidence preserves logical identity and additive billing across replay", async () => {
  const { slug: festivalSlug, editionYear } = reviewed;
  const observedAt = "2026-11-03T17:47:21.000Z";
  const programEntryFetchUrl = new URL("/lineup/", sourceUrl).href;
  const contentHash = sha256Text(currentCapture);
  const document = { stepId: "entry", url: sourceUrl, observedAt, documentSha256: contentHash };
  const preview = { editionYear, documents: [document], requiredCollectionComplete: true };
  const evidence = {
    sourceUrl: programEntryFetchUrl,
    observedAt,
    contentHash,
    adapter: "recipe-program",
  };
  const [name] = reviewed.lineup;
  const programCandidate = {
    schemaVersion: 1,
    festivalSlug,
    sourceUrl,
    fetchedAt: observedAt,
    observedEditionYears: [editionYear],
    warnings: [],
    artistListMode: "additive",
    lineupScope: "announcement",
    lineup: [name],
    status: "partial",
    evidence: [
      { ...evidence, field: "lineup", excerpt: name },
      { ...evidence, field: "status", excerpt: "partial" },
    ],
  };
  const baseline = {
    version: 4,
    year: editionYear,
    status: "PARTIAL",
    completeness: "PARTIAL",
    lineup: [],
    tickets: { ticketStatus: "UNKNOWN" },
  };
  const tx = {
    festival: { findUnique: async () => ({ ...reviewed, updatedAt: new Date(observedAt) }) },
    artist: { findMany: async () => [] },
  };
  const match = {
    festivalSlug,
    entryUrl: sourceUrl,
    programCandidate,
    preview,
    programCompleteCandidate: true,
    programDiagnostic: false,
    programEntryFetchUrl,
  };
  const plan = async (replay, policy = false, mode) =>
    (await planProgramCandidate(tx, baseline, replay.programCandidate, policy, mode, replay))
      .result;
  const accepted = await plan(match);
  assert.equal(accepted.publishable, true, accepted.reviewReasons.join(", "));
  assert.equal(accepted.candidate.sourceUrl, sourceUrl);
  assert.ok(accepted.candidate.evidence.every((e) => e.sourceUrl === programEntryFetchUrl));
  assert.equal(
    (await planProgramCandidate(tx, baseline, programCandidate)).result.publishable,
    false,
  );
  assert.equal((await plan(match, true)).publishable, false);
  assert.equal((await plan(match, false, "adminRefresh")).publishable, false);
  for (const change of [
    (m) => (m.programEntryFetchUrl += "other/"),
    (m) => (m.programCompleteCandidate = false),
    (m) => (m.programDiagnostic = true),
    (m) => m.preview.editionYear--,
    (m) => (m.preview.documents[0].url = programEntryFetchUrl),
    (m) => (m.preview.documents[0].observedAt = "2026-11-01T00:00:00.000Z"),
    (m) => (m.programCandidate.evidence[0].sourceUrl = sourceUrl),
    (m) => m.programCandidate.evidence.push(m.programCandidate.evidence[0]),
    (m) => (m.programCandidate.evidence[0].contentHash = "f".repeat(64)),
  ]) {
    const altered = structuredClone(match);
    change(altered);
    assert.equal((await plan(altered)).publishable, false, String(change));
  }
  baseline.lineup = [{ billing: "LINEUP", status: "ANNOUNCED", artist: { name } }];
  const repeated = await planProgramCandidate(
    tx,
    baseline,
    programCandidate,
    false,
    undefined,
    match,
  );
  assert.deepEqual(repeated.result.changes, []);
  assert.deepEqual(repeated.notificationEvents, []);
});

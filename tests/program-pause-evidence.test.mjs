import "./support/in-process-recipe-sandbox.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { verifyProgramCandidateEvidence } from "../lib/ingestion/recipe-program/candidate-evidence.ts";
import {
  runStoredProgram,
  storedVerificationAuthority,
} from "../lib/ingestion/recipe-program/stored-verification.ts";

const editionYear = 2027;
const observedAt = "2026-12-24T09:00:00.000Z";
const notice = "The festival takes a break in 2027 and returns in 2028.";
const smaller = "A smaller event in 2027 is under consideration.";
const facts = { announcedReturnYear: 2028, alternativeEvent: "under_consideration" };
const storedVerification = {
  sha256: "d".repeat(64),
  reviewOnly: true,
  diagnosticOnly: true,
  proposePause: true,
};

function source(url, festivalSlug, body) {
  const { origin, pathname: entryPath } = new URL(url);
  const binding = { origin, entryPath, editionYear, documentPaths: [entryPath] };
  const document = { stepId: "entry", format: "html", url, observedAt, body };
  const verify = (candidate, report, scope = storedVerification) =>
    verifyProgramCandidateEvidence(
      { candidate },
      [document],
      {
        allowedFields: [],
        evidenceAuthority: { storedVerification: scope },
        festivalSlug,
        sourceUrl: url,
        editionYear,
      },
      { version: 4, year: editionYear },
      binding,
      { status: "parsed", value: report },
    );
  return { binding, document, verify };
}

function synthetic(input = {}) {
  const url = "https://example.test/";
  const { text = notice, within = "", mention = smaller, section = "", extra = "" } = input;
  const { claimed = facts, confirmed = claimed, mentions = [mention], scope } = input;
  const body = `<head><link rel="canonical" href="${input.canonical ?? url}"></head><body>
    <main${section}><h1>Example Festival</h1><div class="notice">${text}${within}</div><p>${mention}</p>
    <p>Thank you for 2026.</p>${extra}</main><footer>© 2027</footer></body>`;
  const candidate = {
    schemaVersion: 1,
    festivalSlug: "example",
    sourceUrl: url,
    fetchedAt: observedAt,
    observedEditionYears: [],
    evidence: [],
    warnings: [text],
    ...(claimed && { pause: claimed }),
    ...input.change,
  };
  const report = {
    status: "confirmed",
    editionYear,
    scope: "main",
    edition: { role: "entry", selector: ".notice", text },
    claims: [],
    ...(confirmed && {
      pause: { ...confirmed, mentions: mentions.map((text) => ({ selector: "p", text })) },
    }),
  };
  return source(url, "example", body).verify(candidate, report, scope);
}

test("both stored programs together propose a pause with the official text, address and time", () => {
  const { status, candidate } = synthetic();
  assert.equal(status, "diagnostic");
  assert.deepEqual(candidate.warnings, [notice]);
  assert.deepEqual(candidate.lifecycle, {
    festivalSlug: "example",
    editionYear,
    lifecycle: "hiatus",
    ...facts,
    sourceUrl: "https://example.test/",
    observedAt,
    excerpt: notice + " | " + smaller,
  });
  const claimed = { announcedReturnYear: null, alternativeEvent: null };
  const text = "There is no festival in 2027.";
  const alone = synthetic({ text, claimed, mentions: [], mention: "See you soon." });
  assert.equal(alone.candidate.lifecycle.excerpt, text);
  assert.equal(alone.candidate.lifecycle.announcedReturnYear, null);
});

test("an unclear or contradictory page proposes nothing", () => {
  for (const [label, input] of Object.entries({
    "tickets for the paused edition": { extra: "<p>Tickets for 2027 are on sale</p>" },
    "edition named in closed details": { extra: "<details><p>Line-up 2027</p></details>" },
    "tickets inside the notice": { within: "<aside>Tickets for 2027 on sale</aside>" },
    "closed details inside the notice": { within: "<details><summary>2027</summary></details>" },
    "another return year": { extra: "<h2>Back in 2029</h2>" },
    "unlisted sentence": { mentions: [] },
    "sentence that is not on the page": { mentions: ["Another sentence"] },
    "return year that no sentence names": { claimed: { ...facts, announcedReturnYear: 2029 } },
    "return before the pause": { claimed: { ...facts, announcedReturnYear: 2026 } },
    "return year left out": { claimed: { ...facts, announcedReturnYear: null } },
    "programs disagree": { confirmed: { ...facts, alternativeEvent: null } },
    "only the parser reads a pause": { confirmed: null },
    "only the verifier reads a pause": { claimed: null, confirmed: facts },
    "another edition": { text: "The festival takes a break in 2026 and returns in 2028." },
    "archived page": { canonical: "https://example.test/archive/" },
    "archived section": { section: ' data-edition-year="2026"' },
    "catalogue facts beside the pause": { change: { status: "tba" } },
    "scope without pause proposals": { scope: { ...storedVerification, proposePause: undefined } },
  }))
    assert.equal(synthetic(input).status, "blocked", label);
  assert.equal(synthetic({ within: "<aside>Follow us</aside>" }).status, "diagnostic");
  assert.equal(synthetic({ claimed: null }).candidate.lifecycle, undefined);
});

test("only a reviewed notice scope can propose a pause", () => {
  const accepts = (change) =>
    storedVerificationAuthority.safeParse({ ...storedVerification, ...change }).success;
  assert(accepts({}));
  assert(!accepts({ diagnosticOnly: undefined }));
  assert(!accepts({ noAnnouncement: true }));
});

const readOfficialPage = String.raw`
function readPause(html) {
  const texts = html("#artistes p").toArray()
    .map((node) => html(node).text().replace(/\s+/g, " ").trim());
  const notices = texts.filter((text) => /faire une pause en 20\d\d pour .* en 20\d\d\.$/.test(text));
  if (notices.length !== 1) throw new Error("The pause is not announced exactly once");
  const [year, back] = notices[0].match(/20\d\d/g).map(Number);
  const other = texts.filter((text) => text.includes("possibilité de proposer en " + year));
  return { notice: notices[0], back, other };
}
`;
const parser =
  readOfficialPage +
  `
function parse({ documents: [doc] }) {
  const { notice, back, other } = readPause(cheerio.load(doc.body));
  return { candidate: {
    schemaVersion: 1, festivalSlug: "rock-en-seine", sourceUrl: doc.url, fetchedAt: doc.observedAt,
    evidence: [], observedEditionYears: [], warnings: [notice],
    pause: { announcedReturnYear: back, alternativeEvent: other.length ? "under_consideration" : null },
  } };
}`;
const verification =
  readOfficialPage +
  `
function parse({ documents: [doc], editionYear }) {
  const { notice, back, other } = readPause(cheerio.load(doc.body));
  return {
    status: "confirmed", editionYear, scope: "#artistes", claims: [],
    edition: { role: "entry", selector: "p", text: notice },
    pause: {
      announcedReturnYear: back, alternativeEvent: other.length ? "under_consideration" : null,
      mentions: other.map((text) => ({ selector: "p", text })),
    },
  };
}`;

test("a stored recipe reads the pause from the retained official Rock en Seine page", async () => {
  const url = "https://www.rockenseine.com/";
  const page = readFileSync(
    new URL("fixtures/rock-en-seine/home-pause-20261224.html", import.meta.url),
    "utf8",
  );
  const read = async (body) => {
    const { binding, document, verify } = source(url, "rock-en-seine", body);
    const recipe = { source: parser, verification };
    const run = await runStoredProgram({ binding, recipe }, { editionYear, documents: [document] });
    assert.equal(run.result.status, "parsed", JSON.stringify(run.result));
    return verify(run.result.value.candidate, run.verification.value);
  };
  const { lifecycle } = (await read(page)).candidate;
  assert.equal(lifecycle.editionYear, 2027);
  assert.equal(lifecycle.announcedReturnYear, 2028);
  assert.equal(lifecycle.alternativeEvent, "under_consideration");
  assert.equal(lifecycle.sourceUrl, url);
  assert.match(lifecycle.excerpt, /faire une pause en 2027 .* \| .* proposer en 2027 /);
  const onSale = page.replace("</section>", "<div><p>Billets 2027 en vente</p></div></section>");
  assert.equal((await read(onSale)).status, "blocked");
});

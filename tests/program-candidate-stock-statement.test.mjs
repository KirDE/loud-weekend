import assert from "node:assert/strict";
import { test } from "node:test";
import { load } from "cheerio";
import {
  stockStatementStructureSha256,
  stockStatementTextSha256,
} from "../lib/ingestion/recipe-program/candidate-stock-statement.ts";
import { verifyProgramCandidateEvidence } from "../lib/ingestion/recipe-program/candidate-evidence.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";
import {
  recipeSourceAuthorityReview,
  recordsCompleteCandidateAuthority,
} from "../lib/ingestion/recipes/source-authority.ts";

const url = "https://festival.example.test/stock/";
const publishedAt = "2026-07-12T12:23:00+02:00";
const observedAt = "2026-09-11T12:23:00.000Z";
const heading = "Admission announcement for Example Festival 2027";
const statement = "All ordinary festival passes for Example Festival 2027 are sold out.";
const qualification = "The mailing list will open later.";
const asset = "https://festival.example.test/static/image.jpg";
const thumbnail = "https://festival.example.test/static/image-small.jpg";
const metadata = [
  `<link rel="canonical" href="${url}">`,
  `<meta property="og:url" content="${url}">`,
  `<meta property="article:published_time" content="${publishedAt}">`,
].join("");
const article =
  `<article id="notice"><h1>${heading}</h1><p class="claim">${statement}</p>` +
  `<p>${qualification}</p><p><a href="${asset}"><img src="${thumbnail}" alt="" ` +
  `srcset="${thumbnail} 320w, ${asset} 680w"></a></p></article>`;
const navigation = '<div class="neighbors"><a href="/past/">Previous announcement</a></div>';
const stylesheet =
  "<style>.conceal, #conceal-content, [data-slot=hidden] { display: none; }</style>";
const body =
  "<html><head>" +
  metadata +
  stylesheet +
  '</head><body><main id="editorial">' +
  navigation +
  article +
  "</main></body></html>";
const scope = {
  article: "#notice",
  editorialBoundary: {
    selector: "#editorial",
    precedingNavigation: { locator: ".neighbors", markupSha256: sha256Text(navigation) },
  },
  stylesheetSha256: sha256Text(JSON.stringify([stylesheet])),
  articleStructureSha256: stockStatementStructureSha256(load(body)("#notice")),
  heading: { selector: "h1", text: heading },
  statement: { selector: ".claim", text: statement },
  publishedAt,
  articleTextSha256: stockStatementTextSha256(load(body)("#notice")),
  decorativeImages: [
    {
      href: asset,
      src: thumbnail,
      srcset: [
        { url: thumbnail, width: 320 },
        { url: asset, width: 680 },
      ],
    },
  ],
};
const authority = {
  sourceUrl: url,
  editionYear: 2027,
  festivalSlug: "stock-statement-fixture",
  allowedFields: ["ticketStatus"],
  evidenceAuthority: { stockStatement: scope },
};
const candidate = {
  schemaVersion: 1,
  festivalSlug: authority.festivalSlug,
  sourceUrl: url,
  fetchedAt: observedAt,
  observedEditionYears: [2027],
  fieldEditionYears: { ticketStatus: [2027] },
  warnings: [],
  evidence: [{ field: "ticketStatus", sourceUrl: url, observedAt }],
  ticketStatus: "sold_out",
};
const document = { stepId: "entry", format: "html", url, observedAt, body };
const verify = (content = body, proposal = candidate, approved = authority, input = document) =>
  verifyProgramCandidateEvidence({ candidate: proposal }, [{ ...input, body: content }], approved);

test("the exact official whole-event notice proves only stock on its own direct capture", () => {
  const result = verify();
  assert.equal(result.status, "verified");
  assert.deepEqual(result.candidate, candidate);
  assert.deepEqual(result.fields, ["ticketStatus"]);
  assert.deepEqual(result.verifiedEvidence, [
    {
      field: "ticketStatus",
      sourceUrl: url,
      observedAt,
      contentHash: sha256Text(body),
      excerpt: [heading, publishedAt, statement].join("; "),
      adapter: "recipe-program",
    },
  ]);
  const neighboring = body.replace(
    "</body>",
    "<aside>Another festival is 7–9 July 2026.</aside></body>",
  );
  assert.equal(verify(neighboring).status, "verified");
  const reordered = body.replace(
    'src="' + thumbnail + '" alt=""',
    'alt="" src="' + thumbnail + '"',
  );
  assert.equal(verify(reordered).status, "verified");
});

test("identical stylesheet can no longer hide the article after its sibling context changes", () => {
  const unrelated = "<aside>Another festival is 7–9 July 2026.</aside>";
  const changedContext = '<div class="notice-preview">New page context</div>';
  for (const selector of [
    "body > main:nth-child(2)",
    ".notice-preview + main > article",
    "body:has(> .notice-preview) > main",
  ]) {
    const styles = `<style>${selector} { display: none; }</style>`;
    const initial = body.replace(stylesheet, styles);
    const approved = {
      ...authority,
      evidenceAuthority: {
        stockStatement: { ...scope, stylesheetSha256: sha256Text(JSON.stringify([styles])) },
      },
    };
    assert.equal(verify(initial, candidate, approved).status, "verified", selector);
    assert.equal(
      verify(initial.replace("</body>", unrelated + "</body>"), candidate, approved).status,
      "verified",
      selector,
    );
    const edited = initial.replace("<body>", "<body>" + changedContext);
    const result = verify(edited, candidate, approved);
    assert.equal(result.status, "diagnostic", selector);
    assert.equal(result.candidate.ticketStatus, undefined);
    assert.deepEqual(result.candidate.evidence, []);
  }
});

test("changed, hidden or contradictory stock prose remains a diagnostic without stock evidence", () => {
  const cases = [
    body.replace("ordinary festival passes", "early-bird festival passes"),
    body.replace("ordinary festival passes", "festival camping upgrades"),
    body.replace("ordinary festival passes", "tickets on the resale market"),
    body.replace(statement, statement.replace("2027", "2026")),
    body.replace("</article>", `<p class="claim">${statement}</p></article>`),
    body.replace("</article>", "<p>New ordinary passes have gone on sale.</p></article>"),
    body.replace("</article>", "New ordinary passes have gone on sale.</article>"),
    body.replace("</article>", "</article><p>New ordinary passes have gone on sale.</p>"),
    body.replace("</article>", "</article>New ordinary passes have gone on sale."),
    body.replace(navigation, navigation.replace("/past/", "/buy-new-passes/")),
    body.replace(navigation, ""),
    body.replace('<main id="editorial">', '<main id="editorial" role="navigation presentation">'),
    body.replace('<main id="editorial">', '<main id="editorial" role="presentation CONTENTINFO">'),
    body.replace('<main id="editorial">', '<main id="editorial" role="banner">'),
    body.replace('<main id="editorial">', '<main id="editorial" role="complementary">'),
    body.replace(
      '<main id="editorial">',
      '<main id="editorial" style="content-visibility:hidden">',
    ),
    body.replace("</head>", "<style>#notice {display:none!important}</style></head>"),
    body.replace(stylesheet, "<style>#notice {display:none!important}</style>"),
    body.replace('<article id="notice">', '<article id="notice" class="conceal">'),
    body.replace("<body>", '<body id="conceal-content">'),
    body.replace("<h1>", '<h1 data-slot="hidden">'),
    body.replace('<p class="claim">', '<p id="wrapper" class="claim">'),
    body.replace(statement, '<span class="conceal">' + statement + "</span>"),
    body.replace("</head>", '<link rel="alternate stylesheet" href="/conceal.css"></head>'),
    body.replace("</article>", "<p inert>New ordinary passes have gone on sale.</p></article>"),
    body.replace(
      "</article>",
      '<p aria-hidden="true">New ordinary passes have gone on sale.</p></article>',
    ),
    body.replace('class="claim"', 'class="claim" hidden'),
    body.replace('class="claim"', 'class="claim" style="opacity: 0%"'),
    body.replace('class="claim"', 'class="claim" data-edition-year="2026"'),
    body.replace("<h1>", '<h1 aria-label="Current buy now">'),
    body.replace('alt=""', 'alt="Buy a new pass"'),
    body.replace(`${asset} 680w`, "https://foreign.example.test/photo.jpg 680w"),
    body.replace(`<a href="${asset}">`, '<a href="/buy/ordinary">'),
    body.replace(publishedAt, "2026-07-13T12:23:00+02:00"),
    body.replace(
      `property="og:url" content="${url}`,
      'property="og:url" content="https://foreign.example.test/',
    ),
    body.replace("</body>", `<link rel="canonical" href="${url}"></body>`),
  ];
  for (const content of cases) {
    assert.notEqual(content, body);
    const result = verify(content);
    assert.equal(result.status, "diagnostic", content);
    assert.equal(result.candidate.ticketStatus, undefined);
    assert.equal(result.candidate.fieldEditionYears, undefined);
    assert.deepEqual(result.candidate.evidence, []);
    assert.equal(result.candidate.warnings.length, 1);
  }
});

test("a stock notice cannot authorize sale, a ticket link, another capture or another proof scheme", () => {
  const proofError = { status: "blocked", reason: "programCandidateEvidenceUnproven" };
  const brokenScope = { ...scope, articleStructureSha256: undefined };
  assert.deepEqual(
    verify(body, candidate, {
      ...authority,
      evidenceAuthority: { stockStatement: brokenScope },
    }),
    proofError,
  );
  assert.deepEqual(verify(body, { ...candidate, ticketStatus: "available" }), proofError);
  assert.equal(
    verify(body, { ...candidate, ticketsUrl: "https://festival.example.test/tickets/" }).status,
    "blocked",
  );
  assert.deepEqual(
    verify(body, candidate, { ...authority, allowedFields: ["ticketStatus", "ticketsUrl"] }),
    proofError,
  );
  assert.deepEqual(
    verify(body, candidate, {
      ...authority,
      evidenceAuthority: { ...authority.evidenceAuthority, editionText: heading },
    }),
    proofError,
  );
  assert.equal(
    verify(body, candidate, authority, { ...document, stepId: "document-1" }).status,
    "blocked",
  );
  assert.equal(
    verify(body, candidate, authority, { ...document, url: new URL("/archive/", url).href }).status,
    "blocked",
  );
  assert.equal(verify(body, { ...candidate, observedEditionYears: [2026] }).status, "blocked");
});

test("changed editorial prose creates a stable diagnostic distinct from structural changes", () => {
  const withNotice = (notice) => body.replace("</article>", "</article>" + notice);
  const warning = (content) => {
    const result = verify(content);
    assert.equal(result.status, "diagnostic");
    assert.deepEqual(result.candidate.evidence, []);
    assert.equal(result.candidate.ticketStatus, undefined);
    return result.candidate.warnings[0];
  };
  const hidden = body.replace('<article id="notice">', '<article id="notice" class="conceal">');
  const reopening = warning(withNotice("<p>New ordinary passes have gone on sale.</p>"));
  assert.notEqual(reopening, warning(hidden));
  assert.equal(reopening, warning(withNotice("<p>New  ORDINARY   passes have gone on sale.</p>")));
  assert.notEqual(
    reopening,
    warning(withNotice("<p>The release of new passes was cancelled.</p>")),
  );
  assert.notEqual(
    warning(hidden),
    warning(body.replace(qualification, "Ordinary sales reopened.")),
  );
  assert.equal(warning(hidden), warning(withNotice("<p hidden>New passes on sale.</p>")));
  const { ticketStatus: _stock, fieldEditionYears: _years, ...noStock } = candidate;
  const guestWarning = { ...noStock, evidence: [], warnings: ["No current stock statement"] };
  const corrected = body.replace(statement, "The festival reopened general admission.");
  const changedWithoutFacts = verify(corrected, guestWarning);
  assert.equal(changedWithoutFacts.status, "diagnostic");
  assert.deepEqual(changedWithoutFacts.candidate.warnings, [warning(corrected)]);
  const disguisedNotice =
    '<div class="neighbors"><p>New ordinary passes have gone on sale.</p></div>';
  assert.equal(warning(body.replace(navigation, disguisedNotice + navigation)), reopening);
  assert.notEqual(
    warning(body.replace(navigation, disguisedNotice.replace("gone on sale", "sold out"))),
    reopening,
  );
  assert.notEqual(
    reopening,
    warning(body.replace("</article>", "<p>Pending new sale.</p></article>")),
  );
});

test("source review authorizes standalone stock only with the normal notification capability", () => {
  const review = recipeSourceAuthorityReview.parse({
    version: 1,
    sourceSha256: "a".repeat(64),
    pairSha256: "a".repeat(64),
    legacyCommitSha: "a".repeat(40),
    inventoryEvidenceSha256: "a".repeat(64),
    transport: "directEntry",
    fields: ["ticketStatus"],
    effects: ["publication", "otherNotifications"],
  });
  const approved = (override, fields = ["ticketStatus"], transport) =>
    recordsCompleteCandidateAuthority({ review: { ...review, ...override } }, fields, transport);
  assert.equal(approved({}), true);
  assert.equal(approved({ effects: ["publication"] }), false);
  assert.equal(
    approved({ fields: ["ticketStatus", "ticketsUrl"] }, ["ticketStatus", "ticketsUrl"]),
    false,
  );
  assert.equal(
    approved({ transport: "composedDocuments" }, ["ticketStatus"], "composedDocuments"),
    false,
  );
  assert.equal(approved({ fields: ["ordinaryAdmission"] }, ["ticketStatus", "ticketsUrl"]), true);
});

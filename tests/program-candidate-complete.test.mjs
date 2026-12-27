import assert from "node:assert/strict";
import test from "node:test";
import { verifyProgramCandidateEvidence } from "../lib/ingestion/recipe-program/candidate-evidence.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";
import { programSelectionEvidence } from "../lib/ingestion/recipes/program-selection.ts";
import { completeCandidateHoldDigest } from "../lib/ingestion/recipes/program-candidate-acknowledgement.ts";

const editionYear = 2027;
const origin = "https://official.example";
const url = origin + "/";
const observedAt = "2026-12-10T00:00:00.000Z";
const body = "<main>2027 — North, East</main>";
const entry = { stepId: "entry", format: "html", url, observedAt, body };
const binding = { origin, entryPath: "/", editionYear, documentPaths: ["/"] };
const evidence = { field: "lineup", sourceUrl: url, observedAt, adapter: "official" };
const candidate = {
  sourceUrl: url,
  fetchedAt: observedAt,
  festivalSlug: "sample",
  schemaVersion: 1,
  observedEditionYears: [editionYear],
  fieldEditionYears: { lineup: [editionYear] },
  artistListMode: "additive",
  lineupScope: "announcement",
  warnings: ["No billing supplied"],
  lineup: ["North", "East"],
  evidence: [evidence, { ...evidence, adapter: "structured" }],
};
const digest = sha256Text(body);
const storedVerification = {
  sha256: digest,
  documentRoles: { startDate: "entry", endDate: "entry", lineup: "entry" },
  completeCandidate: { requiredFields: ["lineup"] },
};
const authority = {
  sourceUrl: url,
  festivalSlug: candidate.festivalSlug,
  editionYear,
  profile: "candidate",
  allowedFields: ["startDate", "endDate", "lineup"],
  evidenceAuthority: { storedVerification },
};
const claim = { field: "lineup", value: candidate.lineup, role: "entry", excerpt: "North, East" };
const report = {
  status: "confirmed",
  editionYear,
  documents: [{ role: "entry", url, observedAt }],
  claims: [claim, { ...claim, excerpt: "North, East (typed)" }],
  artistListMode: "additive",
  lineupScope: "announcement",
  warnings: candidate.warnings,
  requiredFields: ["lineup"],
};
function check({ data = candidate, proof = report, scope = authority, version = 4 } = {}) {
  return verifyProgramCandidateEvidence(
    { candidate: data },
    [entry],
    scope,
    { version, year: editionYear },
    binding,
    { status: "parsed", value: proof },
  );
}

test("complete candidate preserves repeated evidence and warnings without fabricating dates", () => {
  const result = check();
  assert.equal(result.status, "verified");
  assert.deepEqual(result.candidate, candidate);
  assert.deepEqual(result.fields, ["lineup"]);
  assert.deepEqual(
    result.verifiedEvidence,
    report.claims.map(({ excerpt }) => ({
      ...evidence,
      adapter: "recipe-program",
      contentHash: digest,
      excerpt,
    })),
  );
});

test("each claim, required field, disposition, document and credit must agree with the independent verifier", () => {
  for (const change of [
    { warnings: [] },
    { requiredFields: ["endDate"] },
    { claims: [claim] },
    { claims: [claim, { ...claim, value: ["East", "North"] }] },
    { claims: [claim, { ...claim, role: "other" }] },
    { claims: [claim, { ...claim, field: "headliners" }] },
    { lineupScope: undefined },
    { artistListMode: undefined },
    { editionYear: 2026 },
    { documents: [{ role: "entry", url: origin + "/archive", observedAt }] },
  ])
    assert.equal(check({ proof: { ...report, ...change } }).status, "blocked");
  for (const change of [
    { evidence: [evidence, { ...evidence, contentHash: "a".repeat(64) }] },
    { evidence: [evidence, { ...evidence, sourceUrl: origin + "/old" }] },
    { observedEditionYears: [2026, 2027] },
    { fieldEditionYears: { lineup: [2026] } },
    { startDate: "2027-01-02" },
    { warnings: [] },
  ])
    assert.equal(check({ data: { ...candidate, ...change } }).status, "blocked");
  assert.equal(check({ version: 5 }).status, "blocked");
  const stricter = { ...storedVerification, completeCandidate: { requiredFields: ["startDate"] } };
  const scope = { ...authority, evidenceAuthority: { storedVerification: stricter } };
  assert.equal(
    check({ scope, proof: { ...report, requiredFields: ["startDate"] } }).status,
    "blocked",
  );
});

test("a separately confirmed edition interval can support repair without proposing date changes", () => {
  const editionInterval = { startDate: "2027-01-15", endDate: "2027-01-16" };
  const result = check({ proof: { ...report, editionInterval } });
  assert.equal(result.status, "verified");
  assert.deepEqual(result.editionInterval, editionInterval);
  assert.equal(result.candidate.startDate, undefined);
  for (const startDate of ["2026-01-15", "2027-01-17", "2027-01-32"])
    assert.equal(
      check({ proof: { ...report, editionInterval: { ...editionInterval, startDate } } }).status,
      "blocked",
    );
});

test("undated lineup claims retain the registered source and use the exact fetched document", () => {
  const sourceUrl = origin + "/news/2027-release2/";
  const article = { ...entry, stepId: "article", url: sourceUrl };
  const parent = { ...entry, body: '<a href="/news/2027-release2/">Edition</a>' };
  const followLinkPattern = "^/news/2027-release\\d+/?$";
  const linkedHtml = { children: [{ kind: "followLink", role: "article", followLinkPattern }] };
  const testCase = (linked, target = sourceUrl) => {
    const role = linked ? "article" : "entry";
    const documentRoles = { lineup: role };
    const scope = {
      ...authority,
      allowedFields: ["lineup"],
      evidenceAuthority: { storedVerification: { ...storedVerification, documentRoles } },
    };
    const documents = [...report.documents];
    if (linked) documents.push({ role, url: target, observedAt });
    const value = {
      ...report,
      documents,
      claims: report.claims.map((item) => ({ ...item, role })),
    };
    return verifyProgramCandidateEvidence(
      { candidate },
      [linked ? parent : entry, linked ? { ...article, url: target } : undefined].filter(Boolean),
      scope,
      { version: 4, year: editionYear },
      linked
        ? { ...binding, linkedHtml }
        : { ...binding, registeredFetchUrl: true, entryFetchPath: new URL(sourceUrl).pathname },
      { status: "parsed", value },
    );
  };
  for (const linked of [true, false]) {
    const result = testCase(linked);
    assert.equal(result.status, "verified");
    assert.equal(result.candidate.sourceUrl, url);
    assert.equal(result.verifiedEvidence[0].sourceUrl, sourceUrl);
    assert.equal(result.verifiedEvidence[0].contentHash, digest);
  }
  assert.equal(testCase(true, origin + "/news/2027-release3/").status, "blocked");
});

test("undated additions require ordered source credits and exactly one approved article role", () => {
  const articleUrl = origin + "/news/2027-release2/";
  const parent = { ...entry, body: '<a href="/news/2027-release2/">Edition</a>' };
  const article = { ...entry, stepId: "article", url: articleUrl };
  const followLinkPattern = "^/news/2027-release\\d+/?$";
  const linkedHtml = { children: [{ kind: "followLink", role: "article", followLinkPattern }] };
  const verify = ({
    navigation = false,
    change = {},
    proof = {},
    scope = {},
    target = article,
  } = {}) => {
    const requiredFields = ["lineup", "status", ...(navigation ? ["ticketsUrl"] : [])];
    const facts = {
      ...candidate,
      warnings: [],
      status: "partial",
      ...(navigation && { ticketsUrl: origin + "/tickets" }),
      evidence: requiredFields.map((field) => ({ ...evidence, field })),
      ...change,
    };
    const verification = {
      ...storedVerification,
      reviewRosterAdditions: true,
      reviewOnly: true,
      completeCandidate: { requiredFields },
      documentRoles: Object.fromEntries(requiredFields.map((field) => [field, "article"])),
      ...scope,
    };
    return verifyProgramCandidateEvidence(
      { candidate: facts },
      [parent, target].filter(Boolean),
      {
        ...authority,
        allowedFields: requiredFields,
        evidenceAuthority: { storedVerification: verification },
      },
      { version: 4, year: editionYear },
      { ...binding, linkedHtml },
      {
        status: "parsed",
        value: {
          ...report,
          requiredFields,
          sourceCredits: ["Nrth", "East"],
          warnings: facts.warnings,
          documents: [...report.documents, { role: "article", url: target.url, observedAt }],
          claims: requiredFields.map((field) => ({
            ...claim,
            field,
            role: "article",
            value: facts[field],
          })),
          ...proof,
        },
      },
    );
  };
  for (const navigation of [true, false]) {
    const checked = verify({ navigation });
    assert.equal(checked.status, "verified");
    assert.deepEqual(checked.sourceCredits, ["Nrth", "East"]);
    assert.deepEqual(checked.candidate.lineup, candidate.lineup);
    assert(
      checked.verifiedEvidence.every(
        ({ sourceUrl, contentHash }) => sourceUrl === articleUrl && contentHash === digest,
      ),
    );
  }
  for (const change of [
    { target: { ...article, url: origin + "/news/2027-release3/" } },
    { scope: { reviewOnly: undefined } },
    { scope: { reviewArtistCreation: true } },
    { scope: { documentRoles: { lineup: "article", status: "entry" } } },
    { scope: { completeCandidate: { requiredFields: ["lineup"] } } },
    { change: { headliners: ["North"] } },
    { change: { status: "confirmed" } },
    { change: { warnings: ["Requires review"] } },
    { change: { ticketStatus: "available" } },
    { proof: { sourceCredits: undefined } },
    { proof: { sourceCredits: ["North"] } },
    { proof: { sourceCredits: ["North", "NORTH"] } },
    { proof: { sourceCredits: [" North", "East"] } },
    { proof: { editionInterval: { startDate: "2027-01-15", endDate: "2027-01-16" } } },
  ])
    assert.equal(verify(change).status, "blocked", JSON.stringify(change));
  assert.equal(check({ proof: { ...report, sourceCredits: candidate.lineup } }).status, "blocked");
});

test("a complete candidate requires an audited, nonempty subset of its allowed fields", () => {
  const selection = {
    profile: "candidate",
    allowedFields: authority.allowedFields,
    version: 1,
    registrationAuditId: "registration",
    authorityAuditId: "authority",
    programSha256: digest,
    manifestSha256: digest,
    baselineSha256: digest,
    outputSha256: digest,
    expiresAt: observedAt,
    acquisition: [
      { requestedUrl: url, finalUrl: url, redirects: [], contentType: "text/html", status: 200 },
    ],
  };
  const read = (verification) =>
    programSelectionEvidence.safeParse({
      ...selection,
      evidenceAuthority: { storedVerification: verification },
    }).success;
  assert.equal(read(storedVerification), true);
  for (const requiredFields of [[], ["city"], ["lineup", "lineup"]])
    assert.equal(read({ ...storedVerification, completeCandidate: { requiredFields } }), false);
  assert.equal(read({ ...storedVerification, partialAnnouncement: true }), false);
  assert.equal(read({ ...storedVerification, documentRoles: { lineup: "entry" } }), false);
});

test("a complete pair separates the public ticket destination from sealed admission evidence", () => {
  const child = {
    ...entry,
    stepId: "stock",
    url: origin + "/stock",
    body: "<main>2027 Full festival pass on sale</main>",
    observedAt: "2026-12-10T00:00:02.000Z",
  };
  const pair = {
    ...binding,
    documentPaths: ["/", "/stock"],
    linkedHtml: { children: [{ kind: "requiredDocument", role: "stock", targetPath: "/stock" }] },
  };
  const documentRoles = { lineup: "entry", ticketsUrl: "stock", ticketStatus: "stock" };
  const ticketSupplement = { sourceUrl: url, ticketUrl: child.url, editionYear };
  const data = {
    ...candidate,
    ticketsUrl: origin + "/buy",
    ticketStatus: "available",
    ticketSupplement,
    warnings: [],
    evidence: [
      ...candidate.evidence,
      ...["ticketStatus", "ticketsUrl"].map((field) => ({
        field,
        sourceUrl: child.url,
        observedAt,
      })),
    ],
  };
  const proof = {
    ...report,
    ordinaryAdmission: true,
    warnings: [],
    documents: [
      ...report.documents,
      { role: "stock", url: child.url, observedAt: child.observedAt },
    ],
    claims: [
      ...report.claims,
      ...["ticketStatus", "ticketsUrl"].map((field) => ({
        field,
        value: data[field],
        role: "stock",
        excerpt: "2027 Full festival pass on sale",
      })),
    ],
  };
  const verify = (changes = {}, verified = {}, scope = {}, stock = child, routes = pair) =>
    verifyProgramCandidateEvidence(
      { candidate: { ...data, ...changes } },
      [entry, stock].filter(Boolean),
      {
        ...authority,
        allowedFields: Object.keys(documentRoles),
        evidenceAuthority: {
          storedVerification: { ...storedVerification, documentRoles, ...scope },
        },
      },
      { version: 4, year: editionYear },
      routes,
      { status: "parsed", value: { ...proof, ...verified } },
    );
  const result = verify();
  assert.equal(result.status, "verified");
  assert.deepEqual(result.candidate, data);
  const api = {
    ...child,
    url: "https://inventory.example.test/item",
    format: "json",
    body: '{"pass":"open"}',
  };
  const checkout = "https://checkout.example.test/buy";
  const approved = {
    ...binding,
    ticketSupplement: { role: "stock", url: api.url, format: "json", purchaseUrl: checkout },
  };
  const external = (stock = api, ticketsUrl = checkout, status = "available") =>
    verify(
      {
        ticketsUrl,
        ticketStatus: status,
        ticketSupplement: { ...ticketSupplement, ticketUrl: stock.url },
        evidence: data.evidence.map((item) =>
          item.sourceUrl === child.url ? { ...item, sourceUrl: stock.url } : item,
        ),
      },
      {
        documents: [
          ...report.documents,
          { role: "stock", url: stock.url, observedAt: stock.observedAt },
        ],
        claims: proof.claims.map((item) =>
          item.role === "stock"
            ? { ...item, value: item.field === "ticketStatus" ? status : ticketsUrl }
            : item,
        ),
      },
      {},
      stock,
      approved,
    );
  assert.equal(external().status, "verified");
  assert.equal(external(api, checkout, "unavailable").status, "verified");
  assert.equal(external(api, checkout + "/other").status, "blocked");
  for (const change of [
    { url: api.url + "2" },
    { format: "html" },
    { body: "{" },
    { body: "null" },
  ])
    assert.equal(external({ ...api, ...change }).status, "blocked");
  assert.deepEqual(result.candidate.fieldEditionYears, candidate.fieldEditionYears);
  for (const ticketStatus of ["low", "sold_out", "day_tickets_only", "not_on_sale"]) {
    const claims = proof.claims.map((item) =>
      item.field === "ticketStatus" ? { ...item, value: ticketStatus } : item,
    );
    assert.equal(verify({ ticketStatus }, { claims }).status, "verified");
  }
  for (const item of result.verifiedEvidence.slice(-2)) {
    assert.equal(item.sourceUrl, child.url);
    assert.equal(item.contentHash, sha256Text(child.body));
    assert.equal(item.observedAt, child.observedAt);
  }
  for (const change of [
    { sourceUrl: child.url },
    { ticketSupplement: undefined },
    { ticketSupplement: { ...ticketSupplement, ticketUrl: data.ticketsUrl } },
    { ticketSupplement: { ...ticketSupplement, editionYear: 2028 } },
    { ticketSupplement: { ...ticketSupplement, scope: { productId: "parking" } } },
    { ticketStatus: "sold_out" },
    { ticketsUrl: child.url },
    { evidence: [...data.evidence.slice(0, -1), { ...data.evidence.at(-1), sourceUrl: url }] },
    { fieldEditionYears: { ticketStatus: [2026] } },
    { fieldEditionYears: { ticketStatus: [] } },
    { fieldEditionYears: { ...candidate.fieldEditionYears, startDate: [] } },
    { fieldEditionYears: { city: [2026] } },
  ])
    assert.equal(verify(change).status, "blocked");
  for (const change of [
    { ordinaryAdmission: undefined },
    { ordinaryAdmission: "parking" },
    { documents: [proof.documents[0], { ...proof.documents[1], observedAt }] },
    { documents: proof.documents.toReversed() },
    { documents: [proof.documents[0]] },
    { claims: [...proof.claims.slice(0, -1), { ...proof.claims.at(-1), role: "entry" }] },
    { claims: [...proof.claims.slice(0, -1), { ...proof.claims.at(-1), value: child.url }] },
  ])
    assert.equal(verify({}, change).status, "blocked");
  for (const change of [
    { body: "" },
    { body: "x".repeat(10 * 1024 * 1024 + 1) },
    { url: "https://foreign.example/stock" },
    { observedAt: "2025-12-10T00:00:02.000Z" },
    { stepId: "entry" },
    { format: "json" },
  ])
    assert.equal(verify({}, {}, {}, { ...child, ...change }).status, "blocked");
  for (const change of [{ ticketStatus: "entry" }, { ticketsUrl: "entry" }, { lineup: "stock" }])
    assert.equal(
      verify({}, {}, { documentRoles: { ...documentRoles, ...change } }).status,
      "blocked",
    );
  for (const [field, value] of [
    ["ticketsUrl", "https://elsewhere.example/buy"],
    ["ticketStatus", "unknown"],
    ["ticketStatus", "free"],
  ]) {
    const claims = proof.claims.map((item) => (item.field === field ? { ...item, value } : item));
    assert.equal(verify({ [field]: value }, { claims }).status, "blocked");
  }

  const warnings = ["Current availability requires review"];
  const navigation = {
    ticketSupplement: undefined,
    ticketStatus: undefined,
    ticketsUrl: child.url,
    evidence: [...candidate.evidence, { field: "ticketsUrl", sourceUrl: url, observedAt }],
    warnings,
  };
  const navigationProof = {
    ordinaryAdmission: undefined,
    claims: [
      ...report.claims,
      { field: "ticketsUrl", value: child.url, role: "entry", excerpt: "Tickets" },
    ],
    warnings,
  };
  const permission = {
    completeCandidate: { requiredFields: ["lineup"], navigationFromEntry: true },
  };
  assert.equal(verify(navigation, navigationProof).status, "blocked");
  const link = verify(navigation, navigationProof, permission);
  assert.equal(link.status, "verified");
  assert.equal(link.candidate.ticketStatus, undefined);
  assert.equal(link.verifiedEvidence.at(-1).sourceUrl, url);
  assert.equal(
    verify(navigation, { ...navigationProof, ordinaryAdmission: true }, permission).status,
    "blocked",
  );
  assert.equal(
    verify({ ...navigation, warnings: [] }, { ...navigationProof, warnings: [] }, permission)
      .status,
    "blocked",
  );
});

test("incomplete or oversized corrections use a complete hold instead of a partial date decision", () => {
  const startDate = "2027-06-03",
    endDate = "2027-06-05";
  const changes = [
    {
      kind: "date_changed",
      field: "endDate",
      before: "2027-06-04",
      after: endDate,
      reviewRequired: true,
    },
  ];
  const item = { ...evidence, field: "endDate", excerpt: "Current dates" };
  const hold = (facts, items = [item]) => {
    const observed = { ...candidate, ...facts, evidence: items, warnings: [] };
    return completeCandidateHoldDigest(observed, {
      changes,
      candidate: observed,
      publishable: false,
      reviewReasons: ["date_changed requires review"],
    });
  };
  const all = { startDate, endDate };
  assert.equal(hold(all), undefined);
  assert.equal(hold(all, Array(9).fill(item)), undefined);
  assert.match(hold({ endDate }), /^[a-f0-9]{64}$/u);
  assert.match(hold(all, Array(70).fill({ ...item, excerpt: "é".repeat(900) })), /^[a-f0-9]{64}$/u);
});

test("direct stock requires explicit ordinary admission and cannot erase known stock", () => {
  const scope = structuredClone(authority);
  scope.allowedFields.push("ticketsUrl", "ticketStatus");
  Object.assign(scope.evidenceAuthority.storedVerification.documentRoles, {
    ticketsUrl: "entry",
    ticketStatus: "entry",
  });
  const stock = (value, ordinaryAdmission, ticketsUrl) =>
    check({
      scope,
      data: {
        ...candidate,
        ticketStatus: value,
        ...(ticketsUrl && { ticketsUrl }),
        evidence: [
          ...candidate.evidence,
          { ...evidence, field: "ticketStatus" },
          ...(ticketsUrl ? [{ ...evidence, field: "ticketsUrl" }] : []),
        ],
      },
      proof: {
        ...report,
        ordinaryAdmission,
        claims: [
          ...report.claims,
          {
            field: "ticketStatus",
            value,
            role: "entry",
            excerpt: "Current weekend admission",
          },
          ...(ticketsUrl
            ? [{ field: "ticketsUrl", value: ticketsUrl, role: "entry", excerpt: "Tickets" }]
            : []),
        ],
      },
    });
  assert.equal(stock("unknown").status, "blocked");
  assert.equal(stock("unknown", true).status, "blocked");
  assert.equal(stock("available").status, "blocked");
  assert.equal(stock("available", true).status, "verified");
  assert.equal(stock("available", true, url).status, "verified");
  // A festival without tickets has no shop.
  assert.equal(stock("free").status, "blocked");
  assert.equal(stock("free", true).status, "verified");
  assert.equal(stock("free", true, url).status, "blocked");
  assert.equal(check({ scope }).status, "verified");
});

test("repeated sequence claims bind both the entry and an actual child with distinct identities", () => {
  const child = {
    ...entry,
    stepId: "page-1",
    url: origin + "/news/",
    body: "<h2>North, East</h2>Current weekend admission",
  };
  const proof = {
    ...report,
    documents: [...report.documents, { role: child.stepId, url: child.url, observedAt }],
    claims: [claim, { ...claim, role: child.stepId }],
  };
  const sequence = {
    ...binding,
    pageSequence: { maxPages: 5, routes: [{ path: "/news/", format: "html" }] },
  };
  const scope = {
    ...authority,
    evidenceAuthority: {
      storedVerification: {
        ...storedVerification,
        documentRoles: { ...storedVerification.documentRoles, lineup: "entry-and-pages" },
        completeCandidate: { ...storedVerification.completeCandidate, pageSequence: true },
      },
    },
  };
  const verify = (value, proposed = candidate, permission = scope, news = child) =>
    verifyProgramCandidateEvidence(
      { candidate: proposed },
      [entry, news].filter(Boolean),
      permission,
      { version: 4 },
      sequence,
      { status: "parsed", value },
    );
  const result = verify(proof);
  assert.equal(result.status, "verified");
  assert.deepEqual(
    result.verifiedEvidence.map((item) => item.sourceUrl),
    [entry.url, child.url],
  );
  for (const roles of [
    ["entry", "entry"],
    ["page-1", "page-1"],
    ["entry", "page-3"],
    ["entry", "pages"],
  ]) {
    const claims = proof.claims.map((item, i) => ({ ...item, role: roles[i] }));
    assert.equal(verify({ ...proof, claims }).status, "blocked");
  }
  const status = {
    field: "ticketStatus",
    role: "page-1",
    value: "available",
    excerpt: "Current weekend admission",
  };
  const sale = { ...proof, claims: [...proof.claims, status] };
  const withStock = {
    ...candidate,
    ticketStatus: "available",
    evidence: [...candidate.evidence, { sourceUrl: child.url, field: "ticketStatus", observedAt }],
  };
  const withScope = structuredClone(scope);
  withScope.allowedFields.push("ticketsUrl", "ticketStatus");
  Object.assign(withScope.evidenceAuthority.storedVerification.documentRoles, {
    ticketsUrl: "page-1",
    ticketStatus: "page-1",
  });
  assert.equal(verify(sale, withStock, withScope).status, "blocked");
  assert.equal(
    verify({ ...sale, ordinaryAdmission: true }, withStock, withScope).status,
    "verified",
  );
  // The same page contradicts its offer. Only the ticket state is left out.
  const notice = "<p>All festival tickets are sold out!</p>";
  const contradicted = verify({ ...sale, ordinaryAdmission: true }, withStock, withScope, {
    ...child,
    body: notice + child.body,
  });
  assert.equal(contradicted.status, "verified");
  assert.deepEqual(contradicted.fields, ["lineup"]);
  assert.deepEqual(contradicted.candidate, {
    ...candidate,
    soldOutNotice: { sourceUrl: child.url, excerpt: "All festival tickets are sold out!" },
  });
  // The publication accepts free admission from the entry page only.
  for (const value of ["unavailable", "free"])
    assert.equal(
      verify(
        { ...sale, claims: [...proof.claims, { ...status, value }], ordinaryAdmission: true },
        { ...withStock, ticketStatus: value },
        withScope,
      ).status,
      "blocked",
    );
  assert.equal(verify({ ...proof, ordinaryAdmission: true }).status, "blocked");
});

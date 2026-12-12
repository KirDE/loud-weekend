import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { load } from "cheerio";
import { extractFestivalCandidate } from "../lib/ingestion/extract.ts";
import {
  programCandidateEvidenceAuthority,
  verifyProgramCandidateEvidence,
} from "../lib/ingestion/recipe-program/candidate-evidence.ts";
import { readProgramCandidate } from "../lib/ingestion/recipe-program/candidate-result.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";

const body = await readFile(
  new URL("./fixtures/masters-of-rock-2027-home.html", import.meta.url),
  "utf8",
);
const url = "https://www.mastersofrock.cz/";
const observedAt = "2026-12-09T14:00:00.000Z";
const source = {
  festivalSlug: "masters-of-rock",
  url,
  editionYear: 2027,
  strategies: ["json_ld_event", "html_fallback"],
  refreshPolicy: "every_3_days",
  enabled: true,
};
const allowedFields = ["startDate", "endDate", "lineup", "status", "ticketsUrl", "ticketStatus"];
const evidenceAuthority = programCandidateEvidenceAuthority.parse({
  editionText: "2027 – 23. ročník",
  editionMarker: { attribute: "data-mor-state", value: "active" },
  artistMarker: "data-mor-band",
  tickets: { url: url + "cs/masters-of-rock-vstupenky", text: "Koupit vstupenky" },
  admission: {
    headingText: "Masters of Rock 2027",
    sectionMarker: ".mor-price-section",
    headingMarker: ".straight-line-wrapper",
    cardMarker: ".mor-price-card",
    productText: "Na stání",
    durationText: "4 dny",
    currency: "Kč",
    checkoutUrl: url + "cs/koncerty/2027-masters-of-rock",
    buyText: "Koupit vstupenku ↗",
    soldOutText: "Vyprodáno",
  },
});
const authority = {
  festivalSlug: source.festivalSlug,
  sourceUrl: url,
  editionYear: 2027,
  allowedFields,
  evidenceAuthority,
};
const sourceProof = {
  document: "entry",
  scope: ".mor-hero-side",
  edition: "div > span",
  interval: "div > .mor-hero-meta > strong",
  lineup: { scope: ".mor-hero-lineup", items: "span" },
  ticketsLink: "div > a",
  admission: {
    scope: ".mor-price-section",
    heading: ".container > .mor-section-head > div > .straight-line-wrapper",
    cards: ".container > .mor-price-grid > .mor-price-card",
    product: "h3",
    duration: ".mor-price-note",
    price: ".mor-price",
  },
};
const evidenceRejected = { status: "blocked", reason: "programCandidateEvidenceUnproven" };
const captureRejected = { status: "blocked", reason: "programCaptureMismatch" };
const scopeRejected = { status: "blocked", reason: "programCandidateOutOfScope" };
const document = (body) => ({ stepId: "entry", url, format: "html", observedAt, body });
const fromLegacy = (input = body) => extractFestivalCandidate(input, source, observedAt);
const verify = (html, candidate = fromLegacy(html), proof = sourceProof, approved = authority) =>
  verifyProgramCandidateEvidence({ candidate, sourceProof: proof }, [document(html)], approved);

function rewrite(edit) {
  const html = load(body);
  edit(html);
  return html.html();
}

const checkout = 'a[href="/cs/koncerty/2027-masters-of-rock"]';
const ordinary = ".mor-price-card.is-primary";

test("the complete retained candidate is unchanged and each bounded proof is visible", () => {
  const candidate = fromLegacy();
  assert.equal(candidate.lineup.length, 25);
  assert.equal(candidate.ticketStatus, "available");
  const verified = verify(body);
  assert.equal(verified.status, "verified");
  assert.deepEqual(verified.candidate, candidate);
  assert.deepEqual(new Set(verified.fields), new Set(allowedFields));

  const moved = body.replace("08–11.07.2027", "09–12.07.2027");
  const changed = fromLegacy(moved);
  assert.deepEqual([changed.startDate, changed.endDate], ["2027-07-09", "2027-07-12"]);
  assert.equal(verify(moved).status, "verified");
  assert.deepEqual(verify(moved, candidate), evidenceRejected);
});

test("durable evidence comes from visible captured witnesses regardless of guest metadata", () => {
  const candidate = fromLegacy();
  const mutated = {
    ...candidate,
    evidence: candidate.evidence.map((item) => ({
      ...item,
      contentHash: "a".repeat(64),
      excerpt: "Invented guest evidence",
      adapter: "invented",
    })),
  };
  const verified = verify(body, mutated);
  assert.equal(verified.status, "verified");
  assert.deepEqual(verified.candidate, mutated);
  assert.deepEqual(verified.verifiedEvidence, verify(body, candidate).verifiedEvidence);
  assert.deepEqual(
    verified.verifiedEvidence.map(({ field }) => field),
    verified.fields,
  );
  const excerpts = Object.fromEntries(
    verified.verifiedEvidence.map(({ field, excerpt }) => [field, excerpt]),
  );
  assert.match(excerpts.startDate, /2027 – 23\. ročník.*08–11\.07\.2027/u);
  assert.equal(excerpts.startDate, excerpts.endDate);
  assert(excerpts.lineup.includes(candidate.lineup[0]));
  assert.equal(excerpts.status, excerpts.lineup);
  assert(excerpts.ticketsUrl.includes(evidenceAuthority.tickets.text));
  assert(excerpts.ticketsUrl.includes(evidenceAuthority.tickets.url));
  assert.match(excerpts.ticketStatus, /Na stání.*4 dny.*Kč.*Koupit vstupenku/u);
  for (const proof of verified.verifiedEvidence) {
    assert.equal(proof.sourceUrl, url);
    assert.equal(proof.observedAt, observedAt);
    assert.equal(proof.contentHash, sha256Text(body));
    assert.equal(proof.adapter, "recipe-program");
    assert(proof.excerpt.length <= 2000);
    assert(!proof.excerpt.includes("Invented guest evidence"));
  }
  const longLineup = candidate.lineup.map((name) => name + " " + "🎶".repeat(36));
  const longer = rewrite((html) =>
    html(".mor-hero-lineup span").each((index, element) => html(element).text(longLineup[index])),
  );
  const withLongerLineup = verify(longer, { ...candidate, lineup: longLineup });
  assert.equal(withLongerLineup.status, "verified");
  const longerEvidence = withLongerLineup.verifiedEvidence.find(({ field }) => field === "lineup");
  assert.equal(longerEvidence.excerpt.length, 2000);
  assert(longerEvidence.excerpt.isWellFormed());
  assert.equal(longerEvidence.contentHash, sha256Text(longer));
});

test("alternate locators cannot override a competing rendered interval in the active edition", () => {
  const candidate = fromLegacy();
  const alternate = { ...sourceProof, interval: ".alternate-date" };
  const fixture = (competing) =>
    rewrite((html) => {
      html(".mor-hero-side strong").first().replaceWith(competing);
      html(".mor-hero-side").append('<p class="alternate-date">08–11.07.2027</p>');
    });
  const conflict = fixture("<strong>09–12.07.2027</strong>");
  assert.deepEqual(verify(conflict, candidate, alternate), evidenceRejected);
  const inline = fixture("<strong>09<b>–</b>12.07.2027<span hidden>obsolete label</span></strong>");
  assert.deepEqual(verify(inline, candidate, alternate), evidenceRejected);
  const hidden = fixture("<strong hidden>09–12.07.2027</strong>");
  assert.equal(verify(hidden, candidate, alternate).status, "verified");
  const same = fixture("<strong>8 – 11.07.2027</strong>");
  assert.equal(verify(same, candidate, alternate).status, "verified");
  const archive = rewrite((html) => html(".mor-hero-side").after("<p>09–12.07.2027</p>"));
  assert.equal(verify(archive, candidate).status, "verified");
});

test("capture identity, observation time, document kind and unsupported fields fail closed", () => {
  const candidate = fromLegacy();
  const output = { candidate, sourceProof };
  assert.deepEqual(
    verifyProgramCandidateEvidence(
      output,
      [
        {
          ...document(body),
          observedAt: "2026-12-09T14:01:00.000Z",
        },
      ],
      authority,
    ),
    captureRejected,
  );
  assert.deepEqual(
    verifyProgramCandidateEvidence(
      output,
      [
        {
          ...document(body),
          url: "https://foreign.example.test/",
        },
      ],
      authority,
    ),
    captureRejected,
  );
  assert.deepEqual(
    verifyProgramCandidateEvidence(output, [{ ...document(body), stepId: "child" }], authority),
    captureRejected,
  );
  assert.deepEqual(
    verifyProgramCandidateEvidence(output, [{ ...document(body), format: "json" }], authority),
    captureRejected,
  );
  const city = {
    ...candidate,
    city: "Fixture",
    evidence: [
      ...candidate.evidence,
      {
        field: "city",
        sourceUrl: url,
        observedAt,
      },
    ],
  };
  assert.deepEqual(verify(body, city), scopeRejected);
  assert.deepEqual(
    verify(body, city, sourceProof, { ...authority, allowedFields: [...allowedFields, "city"] }),
    evidenceRejected,
  );
  assert.deepEqual(
    verify('<base href="https://foreign.example.test/">' + body, candidate),
    evidenceRejected,
  );
  assert.deepEqual(
    verify(
      rewrite((html) =>
        html("head").append('<link rel="canonical" href="https://foreign.example.test/">'),
      ),
      candidate,
    ),
    evidenceRejected,
  );
});

test("hidden edition and artist witnesses, competing scope and omitted credits cannot establish a full result", () => {
  const candidate = fromLegacy();
  const bad = [
    rewrite((html) => html(".mor-hero-side").attr("data-mor-state", "archived")),
    rewrite((html) => html(".mor-hero-meta strong").attr("style", "opacity:.0%")),
    rewrite((html) => html(".mor-hero-side > div > span").attr("aria-hidden", "true")),
    rewrite((html) => html(".mor-hero-lineup span").first().attr("hidden", "")),
    rewrite((html) =>
      html(".mor-hero-lineup span")
        .first()
        .after('<span data-mor-band="extra">Extra Artist</span>'),
    ),
    rewrite((html) =>
      html(".mor-hero-side").after(html(".mor-hero-side").clone().removeClass("mor-hero-side")),
    ),
  ];
  for (const html of bad) {
    assert.equal(readProgramCandidate(candidate, document(html), authority).status, "decoded");
    assert.deepEqual(verify(html, candidate), evidenceRejected);
  }
  assert.deepEqual(
    verify(body, { ...candidate, lineup: candidate.lineup.slice(0, -1) }),
    evidenceRejected,
  );
  assert.deepEqual(
    verify(body, { ...candidate, lineup: [...candidate.lineup].reverse() }),
    evidenceRejected,
  );
  assert.deepEqual(verify(body, { ...candidate, status: "confirmed" }), evidenceRejected);
  function without(...fields) {
    return {
      ...candidate,
      ...Object.fromEntries(fields.map((field) => [field, undefined])),
      evidence: candidate.evidence.filter(({ field }) => !fields.includes(field)),
    };
  }
  assert.deepEqual(verify(body, without("endDate")), evidenceRejected);
  assert.deepEqual(verify(body, without("lineup", "status")), evidenceRejected);
  const missingLineup = rewrite((html) => html(".mor-hero-lineup").remove());
  const warning = fromLegacy(missingLineup);
  assert.equal(warning.lineup, undefined);
  assert(warning.warnings.length);
  assert.deepEqual(verify(missingLineup).candidate, warning);
});

test("an explicitly sold-out ordinary pass requires no competing enabled checkout", () => {
  const sold = rewrite((html) => {
    html(ordinary + " h3").append(" vyprodáno");
    html(checkout).remove();
  });
  const candidate = fromLegacy(sold);
  assert.equal(candidate.ticketStatus, "sold_out");
  assert.equal(verify(sold).status, "verified");
  const opposite = rewrite((html) => html(ordinary + " h3").append(" vyprodáno"));
  assert.deepEqual(verify(opposite, candidate), evidenceRejected);
  assert.deepEqual(verify(opposite, fromLegacy()), evidenceRejected);
  const negated = rewrite((html) => {
    html(ordinary).append("<p>zatím není <b>vyprodáno</b></p>");
    html(checkout).remove();
  });
  assert.deepEqual(verify(negated, candidate), evidenceRejected);
  const explicit = rewrite((html) => {
    html(ordinary).append("<p>Vyprodáno</p>");
    html(checkout).remove();
  });
  assert.equal(verify(explicit, candidate).status, "verified");
});

test("stock claims require the visible regular product, paid price and exact enabled checkout", () => {
  const candidate = fromLegacy();
  const bad = [
    rewrite((html) => html(ordinary).attr("hidden", "")),
    rewrite((html) => html(ordinary + " .mor-price-note").text("1 den")),
    rewrite((html) => html(ordinary + " .mor-price").text("0 Kč")),
    rewrite((html) => html(ordinary + " .mor-price").attr("aria-hidden", "true")),
    rewrite((html) => html(ordinary + " h3").after("<h4>Reserved seating only</h4>")),
    rewrite((html) => html(checkout).wrap('<div class="disabled">')),
    rewrite((html) => html(checkout).attr("aria-label", "Informace")),
    rewrite((html) => html(checkout).attr("href", "https://unknown.example.test/checkout")),
    rewrite((html) =>
      html(checkout).after(
        '<a href="https://unknown.example.test/checkout">Koupit vstupenku ↗</a>',
      ),
    ),
    rewrite((html) => html(ordinary).after(html(ordinary).clone())),
    rewrite((html) =>
      html(".mor-price-section .straight-line-wrapper").text("Masters of Rock 2026"),
    ),
  ];
  for (const html of bad) assert.deepEqual(verify(html, candidate), evidenceRejected);
  const noCheckout = rewrite((html) => html(checkout).remove());
  const withoutStock = fromLegacy(noCheckout);
  assert.equal(withoutStock.ticketStatus, undefined);
  const { admission: _admission, ...withoutAdmissionPolicy } = evidenceAuthority;
  const accepted = verify(noCheckout, withoutStock, sourceProof, {
    ...authority,
    evidenceAuthority: withoutAdmissionPolicy,
  });
  assert.equal(accepted.status, "verified");
  assert.deepEqual(accepted.candidate, withoutStock);
  assert(!accepted.verifiedEvidence.some(({ field }) => field === "ticketStatus"));
  assert.deepEqual(verify(noCheckout, candidate), evidenceRejected);
});

test("the approved current section cannot be selected around a competing current heading", () => {
  const candidate = fromLegacy();
  const competing = (heading) =>
    rewrite((html) => {
      const section = html(".mor-price-section");
      const second = section.clone().removeClass("mor-price-section");
      second.find(".straight-line-wrapper").text(heading);
      section.after(second);
    });
  assert.deepEqual(verify(competing("Masters of Rock 2027"), candidate), evidenceRejected);
  assert.equal(verify(competing("Masters of Rock 2026"), candidate).status, "verified");
  const repeatedEditionTitle = rewrite((html) => {
    html(".mor-price-section").before(
      '<section><span class="straight-line-wrapper">Masters of Rock 2027</span></section>',
    );
  });
  assert.equal(verify(repeatedEditionTitle, candidate).status, "verified");
});

test("the public website ticket link and its checkout witness are independent", () => {
  const wrongPublicLink = rewrite((html) =>
    html(".mor-hero-side a").attr("href", evidenceAuthority.admission.checkoutUrl),
  );
  assert.deepEqual(verify(wrongPublicLink, fromLegacy()), evidenceRejected);
  const wrongCheckout = rewrite((html) =>
    html(checkout).attr("href", evidenceAuthority.tickets.url),
  );
  assert.deepEqual(verify(wrongCheckout, fromLegacy()), evidenceRejected);
});

test("a legacy diagnostic survives without publication evidence or claimed facts", () => {
  const wrongYear = body.replaceAll("2027", "2028");
  const candidate = fromLegacy(wrongYear);
  assert.deepEqual(candidate.observedEditionYears, [2028]);
  assert.equal(candidate.lineup, undefined);
  assert.deepEqual(
    verifyProgramCandidateEvidence({ candidate }, [document(wrongYear)], authority),
    {
      status: "diagnostic",
      candidate,
    },
  );
});

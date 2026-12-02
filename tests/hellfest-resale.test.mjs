import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { collectHellfestResaleObservation } from "../lib/ingestion/hellfest-offer-collector.ts";

import { extractHellfestResaleEvidence } from "../lib/ingestion/adapters/hellfest-resale.ts";

const officeUrl = "https://tickets.hellfest.fr/en/index.html";
const resaleUrl = "https://tickets.hellfest.fr/en/resale.html";
const officeHtml = `<title>Hellfest 2027 | Official ticket office</title>
  <link rel="canonical" href="https://tickets.hellfest.fr/en/">
  <a class="vente vente--complete" href="./resale.html">Official resale</a>`;
const resaleHtml = `<title>Official resale | Hellfest 2027</title>
  <link rel="canonical" href="${resaleUrl}"><h1>Official resale</h1>`;
const observedAt = "2026-12-02T10:52:00.000Z";
const input = {
  office: { html: officeHtml, finalUrl: officeUrl, status: 200 },
  resale: { html: resaleHtml, finalUrl: resaleUrl, status: 200 },
  editionYear: 2027,
  observedAt,
};

test("proves an exact-edition resale information link without claiming price or availability", () => {
  assert.deepEqual(extractHellfestResaleEvidence(input), {
    url: resaleUrl,
    sourceUrl: officeUrl,
    observedAt,
    officeHash: createHash("sha256").update(officeHtml).digest("hex"),
    pageHash: createHash("sha256").update(resaleHtml).digest("hex"),
  });
});

test("rejects archives, failed or unexpected responses, and a mismatched canonical", () => {
  for (const invalid of [
    { ...input, editionYear: 2026 },
    { ...input, observedAt: "yesterday" },
    { ...input, office: { ...input.office, status: 503 } },
    { ...input, resale: { ...input.resale, finalUrl: resaleUrl + "?session=foreign" } },
    { ...input, resale: { ...input.resale, html: resaleHtml.replace("2027", "2026") } },
    { ...input, resale: { ...input.resale, html: resaleHtml.replace(resaleUrl, officeUrl) } },
  ])
    assert.equal(extractHellfestResaleEvidence(invalid), null);
});

test("does not mistake hidden, ancillary or third-party links for official ordinary resale", () => {
  for (const html of [
    officeHtml.replace("<a ", "<a hidden "),
    `<base href="https://other.invalid/">${officeHtml}`,
    officeHtml.replace("<a ", '<a style="display:none" '),
    officeHtml.replace("<a ", '<a style="opacity: 0" '),
    officeHtml.replace("<a ", '<div style="opacity: 0 !important"><a ') + "</div>",
    officeHtml.replace("./resale.html", "./extreme-zone-resale.html"),
    officeHtml.replace("./resale.html", "https://third-party.invalid/en/resale.html"),
    officeHtml.replace("./resale.html", "./resale.html?session=foreign"),
  ])
    assert.equal(
      extractHellfestResaleEvidence({ ...input, office: { ...input.office, html } }),
      null,
    );
});

const response = (html, url, init = {}) => {
  const value = new Response(html, { headers: { "content-type": "text/html" }, ...init });
  Object.defineProperty(value, "url", { value: url });
  return value;
};

test("collector follows only the verified ordinary destination without credentials or redirects", async () => {
  const requests = [];
  const observed = await collectHellfestResaleObservation(2027, {
    fetchImpl: async (target, options) => {
      requests.push(target);
      assert.equal(options.credentials, "omit");
      assert.equal(options.redirect, "error");
      return response(target === officeUrl ? officeHtml : resaleHtml, target);
    },
  });
  assert.deepEqual(requests, [officeUrl, resaleUrl]);
  assert.ok(observed);
  assert.equal(extractHellfestResaleEvidence({ ...observed, editionYear: 2027 })?.url, resaleUrl);
});

test("collector does not follow a foreign or archive link, and rejects an unexpected destination", async () => {
  const requests = [];
  const observed = await collectHellfestResaleObservation(2026, {
    fetchImpl: async (target) => {
      requests.push(target);
      return response(officeHtml, target);
    },
  });
  assert.equal(observed, null);
  assert.deepEqual(requests, [officeUrl]);
  await assert.rejects(
    collectHellfestResaleObservation(2027, {
      fetchImpl: async (target) =>
        target === officeUrl
          ? response(officeHtml, target)
          : response(resaleHtml, "https://third-party.invalid/"),
    }),
    /identity/,
  );
});

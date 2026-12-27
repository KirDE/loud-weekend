import assert from "node:assert/strict";
import test from "node:test";
import {
  commonsPicture,
  introduction,
  settledRevision,
} from "../lib/catalog/artist-media-sources.ts";
import {
  articleAnswer,
  commonsAnswer,
  introductionAnswer,
} from "./support/artist-media-answers.ts";

const now = new Date("2027-01-15T12:00:00Z");
const file = (...answer: Parameters<typeof commonsAnswer>) =>
  commonsPicture(commonsAnswer(...answer), now);

test("a picture needs a free licence and everything that this licence asks us to name", () => {
  assert.deepEqual(file(), {
    downloadUrl: "https://upload.wikimedia.org/960px-Band.jpg",
    sha1: "a".repeat(40),
    sourceUrl: "https://commons.wikimedia.org/wiki/File:Band.jpg",
    author: "Jane Doe",
    license: "CC BY-SA 4.0",
    licenseUrl: "https://creativecommons.org/licenses/by-sa/4.0",
  });
  // The holder can ask for another name than the author's.
  assert.equal(file({ Attribution: "<i>Agency &amp; Co</i>" })?.author, "Agency & Co");
  const free = {
    License: "pd-self",
    LicenseShortName: "Public domain",
    LicenseUrl: "",
    Artist: "",
  };
  assert.deepEqual([file(free)?.author, file(free)?.licenseUrl], [null, null]);
  const attribution = { License: "", LicenseShortName: "Attribution", LicenseUrl: "" };
  assert.equal(file(attribution)?.license, "Attribution");
  assert.equal(file({ ...attribution, Artist: "" }), null);
  assert.ok(file({ Restrictions: "personality" }));
  assert.ok(file({ Categories: "Flickr images missing SDC source of file" }));

  for (const metadata of [
    { License: "cc-by-nc-4.0" },
    { License: "cc-by-nd-2.0" },
    { License: "gfdl" },
    { License: "" },
    { Artist: "" },
    { LicenseUrl: "" },
    { LicenseUrl: "https://example.test/licenses/by-sa/4.0" },
    { Restrictions: "trademarked" },
    { Categories: "Bands|Media without a source as of 1 January 2027" },
    { Categories: "Deletion requests January 2027" },
  ])
    assert.equal(file(metadata), null, JSON.stringify(metadata));
  for (const info of [
    { mime: "image/svg+xml" },
    { mime: "video/webm" },
    { thumburl: "https://example.test/960px-Band.jpg" },
  ])
    assert.equal(file({}, info), null, JSON.stringify(info));
  assert.equal(commonsPicture({ query: { pages: [{ missing: true }] } }, now), null);
  // The caption names every author, or the picture is not shown.
  const credit = "Jane Doe and John Roe, ".repeat(20).trim();
  assert.equal(file({ Artist: credit })?.author, credit);
  assert.equal(file({ Artist: credit.repeat(2) }), null);
  // Replaced a few hours ago: neither accepted nor refused, unless its licence is refused already.
  const replaced = { timestamp: "2027-01-15T02:00:00Z" };
  assert.equal(file({}, replaced), undefined);
  assert.equal(file({ License: "gfdl" }, replaced), null);
});

test("an article gives its newest revision that stood for a day", () => {
  const read = (...input: Parameters<typeof articleAnswer>) =>
    settledRevision(articleAnswer(...input), "Q1", now);
  const old = [7, "2027-01-02T00:00:00Z"] as const;
  assert.deepEqual(read("Q1", [[9, "2027-01-10T00:00:00Z"], old]), { title: "Band", revision: 9 });
  // Changed today, and corrected within an hour on the day before.
  const fresh = [9, "2027-01-15T10:00:00Z"] as const;
  assert.equal(read("Q1", [fresh, old])?.revision, 7);
  const corrected = [
    [9, "2027-01-10T01:00:00Z"],
    [8, "2027-01-10T00:00:00Z"],
  ] as const;
  assert.equal(read("Q1", [fresh, ...corrected, old])?.revision, 9);
  const reverted = [8, "2027-01-08T00:00:00Z", ["mw-reverted"]] as const;
  assert.equal(read("Q1", [fresh, reverted, old])?.revision, 7);
  assert.equal(read("Q1", [fresh]), undefined);
  assert.equal(read("Q2", [old]), null);
  assert.equal(read("Q1", [old], { disambiguation: "" }), null);
});

test("an introduction is plain text that ends with a sentence", () => {
  const read = (html: string, language: "en" | "de" | "ru" = "en") =>
    introduction(introductionAnswer(html), language);
  assert.equal(
    read(
      `<div role="note"><p>Not to be confused with X.</p></div><table><tr><td><p>Box</p></td></tr></table>
       <p><style>.a{}</style></p><p><b>Band</b> (<small>pronounced</small> <span class="IPA">[bænd]</span>; born
       1990) is a rock band<sup class="reference">[1]</sup> from <a href="/x">Town</a> .[2]</p>
       <p>It has "three" albums.</p>`,
    ),
    'Band (pronounced; born 1990) is a rock band from Town. It has "three" albums.',
  );
  assert.equal(
    read(
      '<p>Anna B (French pronunciation: <span class="IPA">[an]</span>; born 1968) is a singer from Paris.</p>',
    ),
    "Anna B (born 1968) is a singer from Paris.",
  );
  assert.equal(
    read("<p>Die Gruppe (<sup>1</sup>) wurde am 5. Mai 1999 in Köln gegründet.</p>", "de"),
    "Die Gruppe wurde am 5. Mai 1999 in Köln gegründet.",
  );
  const sentence = `This band has played ${"very ".repeat(30)}long songs. `;
  assert.equal(read(`<p>${sentence.repeat(5)}</p>`), sentence.repeat(2).trim());
  assert.equal(read("<p>A band.</p>"), null);
  assert.equal(read("<p>This article is only a list with the following members of it:</p>"), null);
});

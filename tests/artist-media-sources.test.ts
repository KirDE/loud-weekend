import assert from "node:assert/strict";
import test from "node:test";
import {
  commonsPicture,
  introduction,
  settledRevision,
} from "../lib/catalog/artist-media-sources.ts";
import type { Language } from "../lib/language-preference.ts";
import { wikimediaRequests } from "../lib/catalog/wikimedia-requests.ts";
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
    settledRevision(articleAnswer(...input), "en", "Q1", now);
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

test("a German article does not give a revision that waits for its review", async () => {
  type Revision = readonly [id: number, timestamp: string];
  const corrected: Revision = [12, "2027-01-15T10:00:00Z"];
  const waiting: Revision = [9, "2027-01-10T00:00:00Z"];
  const old: Revision = [7, "2027-01-02T00:00:00Z"];
  const read = (language: Language, reviewed: number[], revisions = [waiting, old]) =>
    settledRevision(articleAnswer("Q1", revisions, {}, reviewed), language, "Q1", now)?.revision;
  assert.equal(read("de", [7]), 7);
  // The last reviewed revision can be older than all listed ones.
  assert.equal(read("de", [3]), 3);
  // Only the time of the next edit is known then. If that was today, the reviewed text can be from today too.
  assert.equal(read("de", [3], [corrected]), undefined);
  assert.equal(read("de", [9, 7]), 9);
  assert.equal(read("de", []), 9);
  assert.deepEqual([read("en", [7]), read("ru", [7])], [9, 9]);
  // Somebody has just corrected the waiting edit.
  assert.equal(read("de", [12, 7], [corrected, waiting, old]), 7);
  assert.equal(read("de", [12], [corrected, waiting, old]), undefined);

  let request = "";
  const send = async (url: string) => {
    request = url;
    return Response.json({});
  };
  await wikimediaRequests(send).fetchArticle("de", "Band");
  for (const name of ["prop", "rvprop"])
    assert.ok(new URL(request).searchParams.get(name)?.split("|").includes("flagged"), name);
});

const read = (html: string, language: Language = "en") =>
  introduction(introductionAnswer(html), language);

test("an introduction is plain text that ends with a sentence", () => {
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

test("an introduction does not break off within its last sentence", () => {
  const filler = `Die Band spielt ${"sehr ".repeat(75)}lange Lieder.`;
  const rest = `${"und noch viel mehr ".repeat(8)}bis heute.`;
  const endings: [Language, string][] = [
    ["de", "Am 24. November 2007 erschien ein Album"],
    ["de", "Sie erhielt den Preis bzw. Titel"],
    ["de", "Sie spielt u. a. Metal"],
    ["en", "Ten albums reached the charts (including 1989's Dr. Feelgood)"],
    ["en", "The song topped the Billboard U.S. Mainstream Rock chart"],
    ["en", "It was their first No. 1 Billboard hit"],
    ["en", "One song reached the charts (as No Words! It was in 1977)"],
    ["en", "They toured with Panic! at the Disco"],
    ["en", "They released Whipped! (1992)"],
    ["en", "They released No Helmets...Just Balls"],
    ["ru", "Группа играла в театре им. Ленина"],
  ];
  for (const [language, ending] of endings) {
    assert.equal(read(`<p>${filler} ${ending} ${rest}</p>`, language), filler, ending);
    // The complete sentence stays when it fits.
    assert.equal(read(`<p>${ending} ${rest}</p>`, language), `${ending} ${rest}`);
  }
  const complete: [Language, string][] = [
    ["de", "Sie besteht seit 1999."],
    ["de", "Sie spielt EDM."],
    ["de", "Ein Lied kam auf Platz 1."],
    ["en", "It began in the 1980s."],
    ["ru", "Группа известна с 90-х."],
  ];
  for (const [language, ending] of complete)
    assert.equal(
      read(`<p>${filler} ${ending} Danach ${rest}</p>`, language),
      `${filler} ${ending}`,
    );
});

test("a long article without an end of its first sentence is not read to its end", () => {
  const start = performance.now();
  for (const part of ["A. ", "(He sang. ", "They play on. and "])
    assert.equal(read(`<p>The band ${part.repeat(60_000)}</p>`), null, part);
  // Reading every sentence again for each new one would take minutes.
  assert.ok(performance.now() - start < 20_000);
});

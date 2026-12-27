import assert from "node:assert/strict";
import test from "node:test";
import { checkArtistLink } from "../lib/catalog/artist-link-check.ts";
import {
  agreedAddresses,
  artistLinkAddress,
  musicBrainzLinks,
  wikidataLinks,
} from "../lib/catalog/artist-link-sources.ts";
import { musicBrainzAnswer, spotifyIdOf, wikidataAnswer } from "./support/artist-link-answers.ts";

const id = "11111111-1111-4111-8111-111111111111";
const otherId = "22222222-2222-4222-8222-222222222222";
const identity = { musicBrainzId: id, spotifyId: spotifyIdOf(id) };
const urls = (addresses) => addresses.map(({ url }) => url);

test("an address has one HTTPS spelling without tracking parameters", () => {
  for (const [value, kind, url] of [
    ["http://www.Band.example/", "Website", "https://www.band.example/"],
    ["https://band.example/en/?utm_source=x&fbclid=1#top", "Website", "https://band.example/en"],
    [
      "https://instagram.com/Band.Live?igsh=abc",
      "Instagram",
      "https://www.instagram.com/band.live/",
    ],
    ["https://m.facebook.com/BandLive/", "Facebook", "https://www.facebook.com/bandlive"],
    ["https://twitter.com/Band_Live", "X", "https://x.com/band_live"],
    ["https://www.tiktok.com/@Band.live", "TikTok", "https://www.tiktok.com/@band.live"],
    ["https://youtube.com/@Band-Live", "YouTube", "https://www.youtube.com/@band-live"],
    [
      "https://www.youtube.com/channel/UCabcdefghijklmnopqrSTUV",
      "YouTube",
      "https://www.youtube.com/channel/UCabcdefghijklmnopqrSTUV",
    ],
  ])
    assert.deepEqual(artistLinkAddress(value), { kind, url });
  for (const value of [
    "ftp://band.example/",
    "https://user:password@band.example/",
    "https://band.example:8443/",
    "https://127.0.0.1/",
    "https://localhost/",
    "https://band.example/?page=3",
    "https://www.facebook.com/profile.php?id=123456",
    "https://www.facebook.com/pages/Band/123456",
    "https://www.instagram.com/p/abcdef/",
    "https://x.com/band/status/1",
    "https://www.youtube.com/watch?v=abcdefghijk",
    "https://www.youtube.com/user/band",
    "not an address",
  ])
    assert.equal(artistLinkAddress(value), null, value);
});

test("both sources must name the address, and only one address of its kind", () => {
  const { addresses, item } = musicBrainzLinks(
    musicBrainzAnswer(id, "Q1", [
      ["social network", "https://www.instagram.com/band/"],
      ["official homepage", "http://www.band.example/"],
      ["official homepage", "https://old.example/", true],
      ["social network", "https://www.facebook.com/band.one"],
      ["social network", "https://twitter.com/band"],
      ["social network", "https://twitter.com/singer"],
      ["youtube", "https://www.youtube.com/@band"],
      ["purchase for download", "https://shop.example/"],
      ["social network", "https://vk.com/band"],
      ["social network", "https://www.threads.net/@band"],
    ]),
    identity,
  );
  assert.equal(item, "Q1");
  assert.deepEqual(
    urls(addresses.filter(({ kind }) => kind === "Website")),
    ["https://www.band.example/"],
    "a profile on an unknown network is not a website",
  );
  const wikidata = wikidataLinks(
    wikidataAnswer("Q1", id, [
      ["P856", "https://band.example"],
      ["P856", "https://old.example/"],
      ["P856", "https://vk.com/band"],
      ["P2003", "Band"],
      ["P2013", "band.two"],
      ["P2002", "band"],
      ["P2002", "singer"],
    ]),
    id,
  );
  assert.deepEqual(urls(agreedAddresses(addresses, wikidata)), [
    "https://www.band.example/",
    "https://www.instagram.com/band/",
  ]);
});

test("a statement counts only if it is current and does not come from MusicBrainz", () => {
  const read = (...statements) => urls(wikidataLinks(wikidataAnswer("Q1", id, statements), id));
  const reference = (property, value) => ({
    snaks: { [property]: [{ datavalue: { value } }] },
  });
  const copy = reference("P248", { id: "Q14005" });
  const site = reference("P854", "https://band.example/contact");
  const address = "https://www.instagram.com/band/";
  assert.deepEqual(read(["P2003", "band"]), [address]);
  assert.deepEqual(read(["P2003", "band", { references: [copy] }]), []);
  assert.deepEqual(read(["P2003", "band", { references: [copy, site] }]), [address]);
  assert.deepEqual(read(["P2003", "band", { rank: "deprecated" }]), []);
  assert.deepEqual(read(["P2003", "band", { qualifiers: { P582: [{}] } }]), []);
  assert.deepEqual(read(["P2003", "former"], ["P2003", "band", { rank: "preferred" }]), [address]);
});

test("the sources count only for the same MusicBrainz and Spotify artist", () => {
  const relations = [["official homepage", "https://band.example/"]];
  const answer = musicBrainzAnswer(id, "Q1", relations);
  assert.deepEqual(musicBrainzLinks(musicBrainzAnswer(otherId, "Q1", relations), identity), {
    addresses: [],
    item: null,
  });
  assert.equal(musicBrainzLinks(answer, identity).item, "Q1");
  const namesake = musicBrainzLinks(answer, { ...identity, spotifyId: spotifyIdOf(otherId) });
  assert.deepEqual([urls(namesake.addresses), namesake.item], [["https://band.example/"], null]);
  const twoItems = [["wikidata", "https://www.wikidata.org/wiki/Q2"]];
  assert.equal(musicBrainzLinks(musicBrainzAnswer(id, "Q1", twoItems), identity).item, null);
  const site = ["P856", "https://band.example/"];
  assert.equal(wikidataLinks(wikidataAnswer("Q1", id, [site]), id).length, 1);
  assert.deepEqual(wikidataLinks(wikidataAnswer("Q1", otherId, [site]), id), []);
  assert.deepEqual(wikidataLinks(wikidataAnswer("Q1", id, [["P434", otherId], site]), id), []);
  assert.deepEqual(wikidataLinks({ entities: { Q1: { claims: [] } } }, id), []);
  assert.deepEqual(wikidataLinks({ entities: { Q1: { missing: "" } } }, id), []);
  assert.throws(() => wikidataLinks({ error: { code: "maxlag" } }, id));
});

test("a link check separates a lost address from an outage and stays on the site", async () => {
  const site = "https://www.band.example/";
  const profile = "https://www.instagram.com/band/";
  const notFound = Object.assign(new Error("getaddrinfo"), { code: "ENOTFOUND" });
  for (const [url, heads, expected] of [
    [site, [{ status: 200 }], "works"],
    [site, [{ status: 403 }], "works"],
    [site, [{ status: 404 }], "gone"],
    [site, [{ status: 410 }], "gone"],
    [site, [notFound], "gone"],
    [site, [{ status: 503 }], "unknown"],
    [site, [new Error("timeout")], "unknown"],
    [site, [{ status: 302 }], "unknown"],
    [site, [{ status: 301, location: "https://en.band.example/" }, { status: 200 }], "works"],
    [site, [{ status: 301, location: "/gone" }, { status: 404 }], "gone"],
    [site, [{ status: 301, location: "http://band.example/" }], "works"],
    [site, [{ status: 301, location: "https://casino.example/" }], "foreign"],
    [site, [{ status: 301, location: "https://notband.example/" }], "foreign"],
    [site, Array(5).fill({ status: 302, location: "/" }), "unknown"],
    [profile, [{ status: 302, location: "/accounts/login/" }, { status: 200 }], "works"],
    [profile, [{ status: 302, location: "https://www.facebook.com/band" }], "foreign"],
  ]) {
    const answers = [...heads];
    const answer = await checkArtistLink(url, async () => {
      const head = answers.shift();
      if (head instanceof Error) throw head;
      return head;
    });
    assert.equal(answer, expected, JSON.stringify(heads));
    assert.equal(answers.length, 0);
  }
});

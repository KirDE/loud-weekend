import assert from "node:assert/strict";
import test from "node:test";

import { artistMetadata } from "../lib/artist-page.ts";
import { isCancelledAct } from "../lib/festival-lineup.ts";
import { festivalDescription, festivalMusicEvent } from "../lib/seo.ts";
import { festival } from "./support/catalog.ts";

const day = (artist, artistSlug, cancelled) => ({ artist, artistSlug, dates: [], cancelled });

test("a reviewed cancellation removes the act from event data and descriptions", () => {
  const item = {
    ...festival,
    headliners: ["Sample Artist"],
    lineup: ["Second Act", "Twin Act"],
    lineupDays: [
      day("Sample Artist", "sample-artist", true),
      day("Second Act", "second-act", false),
      day("Twin Act", "twin-east", true),
      day("Twin Act", "twin-west", false),
    ],
  };
  for (const language of ["en", "de", "ru"]) {
    const event = festivalMusicEvent(item, language);
    assert.deepEqual(
      event.performer.map(({ name }) => name),
      ["Second Act", "Twin Act"],
    );
    assert.doesNotMatch(event.description, /Sample Artist/);

    const describe = (artist) => {
      const cancelled = isCancelledAct(item.lineupDays, artist.slug);
      return artistMetadata(artist, [{ ...item, cancelled }], language);
    };
    const cancelled = describe({ slug: "sample-artist", name: "Sample Artist" });
    assert.doesNotMatch(cancelled.description, /Synthetic Fest/);
    const announced = describe({ slug: "twin-west", name: "Twin Act" });
    assert.match(announced.description, /Synthetic Fest \(Sample City, /);
  }
  const onlyCancelled = { ...item, lineup: [], lineupDays: [item.lineupDays[0]] };
  assert.equal(festivalMusicEvent(onlyCancelled).performer, undefined);
});

test("descriptions say how many announced names they leave out", () => {
  const acts = ["Act A", "Act B", "Act C", "Act D"];
  for (const [language, one, two] of [
    ["en", "Act C, and 1 more.", "Act C, and 2 more."],
    ["de", "Act C und 1 weiterer.", "Act C und 2 weitere."],
    ["ru", "Act C и ещё 1.", "Act C и ещё 2."],
  ]) {
    const describe = (lineup) =>
      festivalDescription({ ...festival, headliners: [], lineup }, language);
    assert.ok(describe(acts.slice(0, 3)).endsWith("Act C."));
    assert.ok(describe(acts).endsWith(one));
    assert.ok(describe([...acts, "Act E", "Act A"]).endsWith(two));

    const undated = { ...festival, startDate: undefined, city: "", editionYear: undefined };
    const appearances = acts.map((name) => ({ ...undated, name }));
    const artist = { slug: "sample-artist", name: "Sample Artist" };
    assert.ok(artistMetadata(artist, appearances, language).description.endsWith(one));
  }
});

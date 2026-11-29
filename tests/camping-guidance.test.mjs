import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseCampingGuidance } from "../lib/ingestion/adapters/camping-guidance.ts";

const fixture = (slug) =>
  readFileSync(new URL(`./fixtures/camping/${slug}.html`, import.meta.url), "utf8");
for (const [slug, before, after, date] of [
  ["alcatraz", /Thursday 5/g, "Friday 6", "2027-08-06"],
  ["wacken-open-air", /Monday, July 26/, "Tuesday, July 27", "2027-07-27"],
]) {
  const page = fixture(slug);
  const parse = (html) => parseCampingGuidance(html, slug, 2027);
  test(`${slug}: the parsed arrival changes with the organizer date`, () => {
    assert.ok(parse(page));
    assert.ok(parse(page.replace(before, after)).some((fact) => fact.earliestDate === date));
  });
  test(`${slug}: absent, hidden or wrong-edition guidance is not replaced by fixed facts`, () => {
    assert.equal(parse(page.replaceAll("2027", "2026")), undefined);
    assert.equal(parse(page.replace(/<p>/g, "<p hidden>")), undefined);
    assert.equal(
      parse(
        page.replaceAll(
          /(?:compulsory for every camper|included in your festival ticket)/g,
          "confirmation pending",
        ),
      ),
      undefined,
    );
  });
}

test("Graspop adopts updated application dates and withholds missing or foreign evidence", () => {
  const page = fixture("graspop");
  const parse = (html) => parseCampingGuidance(html, "graspop", 2027);
  const changed = parse(page.replace("31 May", "30 May"));
  assert.match(changed[0].description.en, /30 May 2027/);
  assert.match(changed[2].description.en, /River Stage and Hall/);
  assert.equal(parse(page.replace("31 May", "32 May")), undefined);
  assert.equal(parse(page.replace("16 June 2027", "16 June 2028")), undefined);
  assert.equal(parse(page.replace("THE INTER CAMPSITE", "A DIFFERENT CAMPSITE")), undefined);
  assert.equal(parse(page.replaceAll("<details", "<details hidden")), undefined);
});

test("alcatraz: both camping endpoints must be valid and ordered", () => {
  const page = fixture("alcatraz");
  for (const ending of ["Monday 2/8", "Sunday 9/8", "Monday 32/8", "Monday 9/13"]) {
    assert.equal(
      parseCampingGuidance(page.replace("Monday 9/8", ending), "alcatraz", 2027),
      undefined,
    );
  }
  const reversedHours = page.replace("Monday 9/8 (noon)", "Thursday 5/8 (8h)");
  assert.equal(parseCampingGuidance(reversedHours, "alcatraz", 2027), undefined);
});

test("alcatraz: every Graveyard opening statement must corroborate the main schedule", () => {
  const page = fixture("alcatraz");
  const opening = "The campsite is open from Thursday 5 August at 9 a.m.";
  const parse = (html) => parseCampingGuidance(html, "alcatraz", 2027);
  for (const conflicting of [
    "The campsite is open from Friday 6 August at 9 a.m.",
    "The campsite is open from Thursday 5 August at 9 p.m.",
    "The campsite is open from Thursday 5 August at a time to be announced.",
  ]) {
    assert.equal(parse(page.replace(opening, `${opening}</p><p>${conflicting}`)), undefined);
    assert.equal(parse(page.replace(opening, `${opening} ${conflicting}`)), undefined);
  }
  assert.deepEqual(parse(page.replace(opening, `${opening}</p><p>${opening}`)), parse(page));
});

test("explicit amenity facts keep their area qualifier and never turn running water into drinking water", () => {
  const alcatraz = parseCampingGuidance(fixture("alcatraz"), "alcatraz", 2027);
  const byField = new Map(alcatraz.map((f) => [f.field, f]));
  assert.match(
    byField.get("electricity").description.en,
    /motorhome campsite.*motorhome or caravan/,
  );
  assert.ok(byField.has("showers") && byField.has("toilets"));
  assert.match(byField.get("schedule").description.en, /2027-08-05.*9:00.*2027-08-09.*12:00/);
  assert.ok(!byField.has("water") && !byField.has("lockers") && !byField.has("cashless"));
  const graspop = parseCampingGuidance(fixture("graspop"), "graspop", 2027);
  const showers = graspop.find((f) => f.field === "showers");
  assert.match(showers.description.en, /Inter campsite.*application and wristband/);
  assert.ok(!graspop.some((f) => f.field === "electricity" || f.field === "water"));
  assert.equal(
    parseCampingGuidance(fixture("alcatraz").replaceAll("2027", "2026"), "alcatraz", 2027),
    undefined,
  );
});

test("unrecognized amenity restrictions are withheld, not lost from translated descriptions", () => {
  const page = fixture("alcatraz");
  const motor = page.replace(
    "is provided per motorhome/caravan.",
    "is provided per motorhome/caravan. Electricity is only available for VIP bookings.",
  );
  const showers = page.replace(
    "(showers and toilets with running water).",
    "(showers and toilets with running water), except during overnight closures.",
  );
  assert.equal(parseCampingGuidance(motor, "alcatraz", 2027), undefined);
  assert.equal(parseCampingGuidance(showers, "alcatraz", 2027), undefined);
});

test("electricity facts retain the observed voltage/amperage in every locale", () => {
  for (const rating of ["220V/16A", "230V/10A"]) {
    const facts = parseCampingGuidance(
      fixture("alcatraz").replace("220V/16A", rating),
      "alcatraz",
      2027,
    );
    const power = facts.find((f) => f.field === "electricity");
    for (const lang of ["en", "de", "ru"]) assert.ok(power.description[lang].includes(rating));
  }
  assert.equal(
    parseCampingGuidance(
      fixture("alcatraz").replace("220V/16A", "rating to be confirmed"),
      "alcatraz",
      2027,
    ),
    undefined,
  );
});

test("unrecognized motorhome additions are not turned into unconditional electrical facts", () => {
  const page = fixture("alcatraz");
  for (const condition of [
    "An additional power fee must be paid.",
    "An advance electricity reservation is required.",
    "Power is supplied during daytime hours.",
  ]) {
    for (const point of ["1 electric hook-up", "(camping ticket compulsory for every camper)"]) {
      assert.equal(
        parseCampingGuidance(page.replace(point, `${condition} ${point}`), "alcatraz", 2027),
        undefined,
      );
    }
  }
  assert.equal(
    parseCampingGuidance(
      page.replaceAll("</div>", "<p>An additional power fee must be paid.</p></div>"),
      "alcatraz",
      2027,
    ),
    undefined,
  );
});

test("recognized motorhome pricing, dimensions and sold-out scope are retained", () => {
  const context =
    "At the Motorhome Campsite near the festival grounds, motorhome ticket holders are allocated " +
    "a pitch measuring up to 6 x 7 m for their motorhome or caravan with awning. 1 electric hook-up " +
    "(220V/16A) is provided per motorhome/caravan. Check the camping info section for the earliest arrival " +
    "and latest departure times. Cost: €109/pitch + €25,5 per camper (camping ticket compulsory for every camper)";
  const page = fixture("alcatraz").replace(
    /At the Motorhome Campsite[^]*?\(camping ticket compulsory for every camper\)/,
    context + "</p><p>Sold out",
  );
  for (const price of ["109", "119"]) {
    const facts = parseCampingGuidance(
      page.replace("€109/pitch", `€${price}/pitch`),
      "alcatraz",
      2027,
    );
    const caveats = facts.find((f) => f.field === "caveats");
    for (const lang of ["en", "de", "ru"]) {
      assert.ok(caveats.description[lang].includes(`€${price}`));
      assert.ok(caveats.description[lang].includes("€25,5"));
      assert.ok(caveats.description[lang].includes("6 × 7"));
    }
    assert.match(caveats.description.en, /Motorhome pitches.*sold out.*not a festival admission/);
  }
  assert.equal(
    parseCampingGuidance(
      page.replace(
        "per motorhome/caravan.",
        "per motorhome/caravan. An additional power fee must be paid.",
      ),
      "alcatraz",
      2027,
    ),
    undefined,
  );
});

test("sanitary qualifiers are recognized as whole statements, not a restriction blocklist", () => {
  const page = fixture("alcatraz");
  const simple = "(showers and toilets with running water).";
  assert.equal(
    parseCampingGuidance(
      page.replace(simple, simple + " An additional access fee must be paid."),
      "alcatraz",
      2027,
    ),
    undefined,
  );
  const detailed = page.replace(
    simple,
    "(showers and toilets with running water), located no more than " +
      "400 meters away. From 2027 onwards, extra showers will be provided to help shorten the morning queues.",
  );
  const facts = parseCampingGuidance(detailed, "alcatraz", 2027);
  const caveats = facts.find((f) => f.field === "caveats");
  for (const lang of ["en", "de", "ru"]) {
    assert.ok(caveats.description[lang].includes("400"));
    assert.ok(caveats.description[lang].includes("2027"));
  }
  assert.equal(
    parseCampingGuidance(detailed.replace("From 2027", "From 2026"), "alcatraz", 2027),
    undefined,
  );
});

test("separate sanitary restrictions cannot contradict published round-the-clock access", () => {
  const page = fixture("alcatraz");
  const target = "(showers and toilets with running water).</p>";
  assert.ok(page.includes(target));
  for (const addition of [
    "<p>Showers close overnight.</p>",
    "<p>An additional access fee must be paid.</p>",
    "<div>Entry requires a separate reservation.</div>",
    "Access is suspended after midnight.",
  ]) {
    assert.equal(
      parseCampingGuidance(page.replace(target, target + addition), "alcatraz", 2027),
      undefined,
    );
  }
});

test("a complete simple observation replaces previously qualified caveats without claiming availability", () => {
  const qualified = parseCampingGuidance(fixture("alcatraz-qualified"), "alcatraz", 2027);
  assert.match(qualified.find((f) => f.field === "caveats").description.en, /sold out/);
  const simple = parseCampingGuidance(fixture("alcatraz"), "alcatraz", 2027);
  const caveat = simple.find((f) => f.field === "caveats");
  assert.ok(caveat, "A complete observation must replace this adapter's previous caveats");
  for (const lang of ["en", "de", "ru"]) {
    assert.ok(caveat.description[lang].length > 0);
    assert.ok(!caveat.description[lang].includes("109"));
    assert.ok(!caveat.description[lang].includes("400"));
  }
  assert.match(caveat.description.en, /separate campsite ticket/);
  assert.doesNotMatch(caveat.description.en, /sold out|available|no restrictions/i);
});

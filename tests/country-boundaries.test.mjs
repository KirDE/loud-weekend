import assert from "node:assert/strict";
import test from "node:test";
import { countryBoundaries } from "../lib/country-boundaries.ts";

const countries = countryBoundaries.features.map(({ properties, geometry }) => ({
  name: properties.name,
  polygons: geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates,
}));

function inRing(ring, x, y) {
  let inside = false;
  for (let i = 1; i < ring.length; i += 1) {
    const [[x1, y1], [x2, y2]] = [ring[i - 1], ring[i]];
    if (y1 > y !== y2 > y && x < x1 + ((y - y1) * (x2 - x1)) / (y2 - y1)) inside = !inside;
  }
  return inside;
}

// Like the map, look at the flat coordinates and at their copies one world to the west and east.
const countriesAt = (longitude, latitude) =>
  countries
    .filter(({ polygons }) =>
      polygons.some((rings) =>
        [-360, 0, 360].some(
          (shift) => rings.filter((ring) => inRing(ring, longitude + shift, latitude)).length % 2,
        ),
      ),
    )
    .map(({ name }) => name);

test("northern seas are not part of a country", () => {
  for (const [sea, longitude, latitude] of [
    ["Norwegian Sea", 2, 67],
    ["Gulf of Bothnia", 22.5, 65.2],
    ["Greenland Sea", -10, 68.5],
    ["Baltic Sea", 20, 58],
  ])
    assert.deepEqual(countriesAt(longitude, latitude), [], sea);
});

test("countries keep their land on both sides of the antimeridian", () => {
  for (const [name, longitude, latitude] of [
    ["Norway", 10, 61],
    ["Sweden", 18, 65],
    ["Finland", 26, 63],
    ["Russia", 37, 55],
    ["Russia", 178, 67],
    ["Russia", -175, 66.5],
    ["Antarctica", 0, -80],
    ["Antarctica", 120, -80],
    ["Antarctica", -120, -80],
  ])
    assert.deepEqual(countriesAt(longitude, latitude), [name], `${longitude}, ${latitude}`);
});

test("no country border crosses the whole map", () => {
  const crossing = countries.flatMap(({ name, polygons }) =>
    polygons.flat().flatMap((ring) =>
      ring
        .slice(1)
        .filter(([longitude], i) => Math.abs(longitude - ring[i][0]) > 180)
        .map(([, latitude]) => `${name} ${latitude.toFixed(1)}`),
    ),
  );
  // Antarctica surrounds the pole, so its outline has to close along the lower end of the map.
  assert.deepEqual(crossing, ["Antarctica -84.7"]);
});

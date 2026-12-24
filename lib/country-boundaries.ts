import { feature } from "topojson-client";
import type { GeometryCollection, Topology } from "topojson-specification";
import countries from "world-atlas/countries-110m.json";

const atlas = countries as unknown as Topology<{ countries: GeometryCollection }>;
export const countryBoundaries = feature(atlas, atlas.objects.countries);

// The map is flat: a step from 180° to -180° becomes a line across the whole world and fills the sea along it.
// Continue such a ring past the antimeridian instead; MapLibre draws that part at the other end of the map.
// The closing point repeats the first one, so a ring around a pole still closes along the end of the map.
for (const { geometry } of countryBoundaries.features) {
  const polygons =
    geometry.type === "Polygon"
      ? [geometry.coordinates]
      : geometry.type === "MultiPolygon"
        ? geometry.coordinates
        : [];
  for (const ring of polygons.flat())
    for (let i = 1; i < ring.length - 1; i += 1)
      ring[i][0] -= 360 * Math.round((ring[i][0] - ring[i - 1][0]) / 360);
}

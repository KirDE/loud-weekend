# City and postal-code origin search

The trip origin picker searches a site-local PostgreSQL gazetteer. It does
not request the device's location or send the input to a geocoding provider.
A search is sent to the site only when submitted; it is not added to a
share URL. Selecting a result saves the public location centroid with
discovery preferences. Calculated distances are straight-line. Result cards show
them with the current origin only while a distance limit or the distance sort is
active; a festival without coordinates says that its distance is unavailable.

Many countries share postal codes. The optional country picker narrows a search
without raising the bounded 15-result limit. With a chosen country, a postal code is found with or without
its country prefix (`LV-2103` or `2103`), however GeoNames writes it. Without a chosen country, it must be typed
as GeoNames writes it. A country-code index supports scoped
availability checks even for small countries appended late in the import history;
the structural migration creates it concurrently to avoid blocking gazetteer writers. Its choices come from the database's
indexed country codes, localized by Intl, never from a hardcoded festival list.
The server keeps the small code list for at most one minute per database client and
coalesces concurrent cold reads, rather than grouping the full gazetteer on every
request. Failures are not cached; genuinely empty indexes are. Newly imported country
choices can take up to one minute to appear. There is no timer or background refresh.
The HTTP response remains private/no-store. Opening the picker loads same-origin
GET metadata (country codes only); submitted
searches remain same-origin POST with the query and optional country code. Changing
country cancels obsolete searches and clears their results. If country metadata fails,
the global search remains usable and a retry control reloads the choices. Picking a
point, not merely changing the filter, persists its centroid in discovery preferences.

A distance limit leaves out festivals without coordinates because their distance is
unknown. A closed list above the results names those that match every other filter.
The genre filter has the same list for festivals without a known genre. A festival with
neither a genre nor coordinates is named there, also when a distance limit is active.

Use country-level place and postal extracts from
[GeoNames](https://www.geonames.org/export/), licensed CC BY 4.0. Download and
extract official files separately; do not commit the archives. Use only
published city/postal centroids, not personal addresses. Preview validation:

```sh
node scripts/import-origin-gazetteer.mjs --country=DE --places=DE.txt --postal=DE-postal.txt
```

On an approved catalogue deployment, apply the additive migration first,
then append `--apply` with the intended DATABASE_URL. A complete country refresh
replaces its previous generation atomically; malformed or empty input
rolls back. If an official postal extract is unavailable, explicitly use
`--cities-only` instead of `--postal=...` to validate/import only populated places.
These modes are mutually exclusive: a missing/broken postal file never silently
falls back to city-only mode. A city-only refresh replaces only that country's
city rows and preserves any previously loaded postal centroids. Its receipt reports
`citiesOnly: true` and `postal: 0` imported, not invented or complete postal coverage.
Document the actual upstream coverage limitation with the operational source hashes;
no geocode match remains a normal outcome when no verified postal centroid exists. Repeat for supported countries and verify at least a city,
a small town, a postal code, a non-match, and local request privacy for
each deployment. Some postal codes are unavailable or approximate in
the public GeoNames data. The five existing origins work without an import.
Their names are interface translations (`origin_*` in `components/LanguageProvider.tsx`) and follow the
selected language. A custom origin keeps its gazetteer name; only its country is localized, by Intl.

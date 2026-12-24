# Database logo serving

`/logos/[filename]` validates the filename and serves the reviewed `AssetBlob`
bytes that the festival's `FestivalLogo` row selects. It enforces MIME/size bounds and returns a byte-derived ETag.
A missing logo returns 404 and a database failure returns 503.
The catalogue marks each festival that has a `FestivalLogo` row (`hasLogo`). For any other
festival the server renders the initials at once and the page requests no image. A request that
fails, also before hydration, ends in the same initials. The UI never tries a static file, so
outages do not resurrect stale assets.
A request whose `If-None-Match` names the stored hash gets a 304 without reading the
image: the database verifies each hash and rejects changes to stored bytes. Festival
cards load their logo only when they come near the view; the festival page loads its
large logo at once.
Publication and logo provenance remain distinct from retrieval. Keep current
route, ETag, fallback-initials and database validation tests in the release suite.

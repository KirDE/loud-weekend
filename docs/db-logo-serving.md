# Database logo serving

`/logos/[filename]` validates the filename and serves the reviewed `AssetBlob`
bytes that the festival's `FestivalLogo` row selects. It enforces MIME/size bounds and returns a byte-derived ETag.
A missing logo returns404 and a database failure returns503. The UI renders
initials without trying a static file, so outages do not resurrect stale assets.
A request whose `If-None-Match` names the stored hash gets a 304 without reading the
image: the database verifies each hash and rejects changes to stored bytes. Festival
cards load their logo only when they come near the view; the festival page loads its
large logo at once.
Publication and logo provenance remain distinct from retrieval. Keep current
route, ETag, fallback-initials and database validation tests in the release suite.

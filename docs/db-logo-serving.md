# Database logo serving

`/logos/[filename]` validates the filename and serves the reviewed `AssetBlob`
bytes that the festival's `FestivalLogo` row selects. It enforces MIME/size bounds and returns a byte-derived ETag.
A missing logo returns 404 and a database failure returns 503.
The catalogue marks each festival that has a `FestivalLogo` row (`hasLogo`). For any other
festival the server leaves the logo out of the card and of the top of the festival page, and the
page requests no image. A request that fails, also before hydration, ends in the initials. The UI
never tries a static file, so outages do not resurrect stale assets.
A request whose `If-None-Match` names the stored hash gets a 304 without reading the
image: the database verifies each hash and rejects changes to stored bytes. Festival
cards load their logo only when they come near the view; the festival page loads its
large logo at once.

## Publish a logo

`POST /api/admin/festival-logos/` stores the logo of a festival from its official site. An administrator can send
it, and so can the [operator on the host](production-deployment.md#administrator-automation-on-the-host):

```bash
jq -n --rawfile image <(base64 -w0 logo.png) '{
  festivalSlug: "sample-fest",
  $image,
  pageUrl: "https://sample-fest.example.org/",
  imageUrl: "https://cdn.example.org/logo.png",
  reason: "Logo in the header of the official site"
}' | operator POST /api/admin/festival-logos/
```

- Look at the file first. It has to be the logo of this festival and not a poster, a sponsor or the logo of one
  act. Prefer a file without a year, because the logo stays for the next edition.
- `pageUrl` is the page that shows the logo, on the official site of the festival. The file itself may come from
  another host. The server does not request either address: they are the evidence in the audit.
- PNG, JPEG and WebP are accepted, up to 2 MB and with at least 96 pixels on the longer side. Convert an SVG first,
  for example with `rsvg-convert -w 512`.
- The server removes an empty border and scales the logo to at most 512 pixels. A transparent logo that the light
  or the dark theme would swallow, such as white letters, gets a ground that it stands out from. The answer names it. Compare
  the result in both themes. If the choice is wrong, for example for white letters beside a black box, send
  `ground` with `light`, `dark` or `none`.
- The answer is `published` or `unchanged`. If the festival has another logo, the request is refused and names its
  hash. Look at the present logo, then repeat the request with this hash as `replaces`.

The audit entry `FESTIVAL_LOGO_PUBLISHED` keeps both addresses, the reason, the time and the previous hash. The next
[cover run](playlist-provider-workers.md#covers) gives the playlists of the festival a new cover.

## Rules for changes

Publication and logo provenance remain distinct from retrieval. Keep current
route, ETag, fallback-initials and database validation tests in the release suite.

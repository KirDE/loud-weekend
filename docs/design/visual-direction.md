# Visual direction

This page says what Loud Weekend should look like and why. The owner accepted this direction, "concert poster", on
December 27, 2026 in [#1129](https://github.com/KirDE/loud-weekend/issues/1129), where you also find the mock-ups.
The pages change one by one, each in its own pull request. Until then they do not follow all of these rules.

## Audience

1. People who plan one or several rock and metal weekends, mostly on a phone, often with a bad connection.
2. Editors who check facts and sources in the admin console.

## Character

The site looks like a concert poster.

- Black ink on warm paper. The dark theme is the same poster at night.
- Large, heavy headlines. Flat blocks and hard lines. No soft shadows, gradients or decorative pictures.
- Neon (`--acid`) only marks what is selected, active, focused or the visitor's own, such as a saved festival. It is a
  surface with dark text. On light paper its contrast is only 1.00:1, so a focus ring there uses `--ink`.
- Orange (`--orange`) is only a surface with dark text, for example the main action. It is never a text colour.

## Principles

- **Facts before atmosphere.** Dates, place, acts and tickets come before slogans and explanations.
- **One main action per page.** A visitor finds it without reading. Everything else is visibly secondary.
- **Unknown values stay quiet.** Leave them out, or say in one line that they are not confirmed yet.
- **Names appear as they are stored.** Do not use `text-transform` on the name of a festival or an artist.
- **The billing comes from the source.** Names are larger only where the source marks headliners. If it does not, all
  names have the same size.
- **The same thing looks the same everywhere:** one button, one field, one badge for one state.
- **Every page is complete without pictures.** A picture adds something. A missing one leaves no gap.

## Do and don't

Each point names a present weakness first.

- Four equal boxes for website, tickets, playlist and setlists hide the ticket link (`.actionGrid` on the festival
  page). Do: one ticket button with its state and check date, and the other links below it.
- The badge "Acts announced" is on nearly every card. Do: a badge only for what differs, such as
  "Festival pass sold out".
- A letter on an orange square fills the place of a missing artist picture (`.artistMonogram`). Do: start with the
  name and the next festivals.
- Orange text on paper has a contrast of only 2.67:1 (`.hero h1 em`). Do: use `--accent-text`, which has at least
  4.5:1 in both themes.
- "Spotify followers: Unknown" tells nothing. Do: leave the line out.

## Tokens

[app/tokens.css](../../app/tokens.css) defines every colour of the style sheets, and the shared type sizes, spaces,
corners, borders, shadows and the motion time. Read the values there.

- [Stylelint](../code-quality.md) rejects a colour value in any other style sheet. Use an existing token. Add one
  only for a new role, with a value for the dark theme if it needs one.
- The browser theme colour in `app/layout.tsx`, the web manifest, the icon, the offline page, the map canvas, the logo
  check and generated pictures cannot read tokens. Some repeat a value, so look there when you change a colour.
- Type sizes are in rem and follow the text size that the visitor has set in the browser. Spaces are in px.
- `app/globals.css` still contains sizes that are not on these scales. Replace them when you redesign the page.
- `tests/design-tokens.test.mjs` calculates the contrast of the common pairs of text and background. Add new pairs.

## Layout

New rules use three steps only: 600, 900 and 1100 px. Other steps in `app/globals.css` go when their page is redesigned.
Start with the phone. In English, German and Russian:

- The main navigation fits in one row on a phone.
- Text wraps. No label or placeholder is cut off, and no page scrolls sideways.

## Fonts

Headlines use Archivo Black, text uses DM Sans ([app/fonts.ts](../../app/fonts.ts)). Neither has Cyrillic letters, so
Russian text uses the visitor's own sans-serif font. This is intended: the font files must not grow.
Check each headline in Russian, because it is wider and looks different.

## Pictures and logos

- **Artist pictures** have a fixed place on the page. The credit line with author, licence and source link stands next
  to them. Use a picture only with a known licence ([#1112](https://github.com/KirDE/loud-weekend/issues/1112)).
- **Festival logos** have a fixed place at the top of the festival page and on the card. Check a logo on the light and
  on the dark ground ([publish a logo](../db-logo-serving.md#publish-a-logo)).
- Many artists have no picture and many festivals no logo. Check every layout without them too: nothing may look
  broken or missing.

## Limits for every page

- Contrast, focus, keyboard order, headings and 200% zoom meet WCAG 2.2 AA.
- Touch targets are at least 24 × 24 CSS pixels, main actions 44.
- Motion is short, never carries information alone and stops with the reduced-motion setting.
- The style sheets stay within [their size limit](../performance/catalogue-mobile.md#size-of-the-html).

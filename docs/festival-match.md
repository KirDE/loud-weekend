# Festivals for a list of bands

`festivalsForBands()` in `lib/festival-match.ts` takes a list of bands and returns the coming festivals that
fit, with the reasons. It only calculates: it reads nothing, stores nothing and uses no AI model. The same
bands, catalogue, day and language always give the same result, whatever the input order is.

## Input

A source of bands only has to deliver `VisitorBand` entries. The calculation does not know the source.

| Field | Meaning |
| --- | --- |
| `slug` | The artist in our catalogue |
| `songs` | Number of liked songs. It is missing for a band chosen by hand |
| `uncertain` | The band was found by its name only. It counts like the others; the page has to mark it |

A repeated band counts once, and its songs add up. It is uncertain only if all its entries are.

## Result

- `matches`: festivals with at least one of the bands in the published line-up. Each has these bands, the ones
  with more songs first, and the shared genres.
- `lineupUnknown`: festivals without a published line-up, with the shared genres. We cannot say yet whether the
  bands play there, so a page must not present them as "no match".

A festival with a published line-up and none of the bands is in neither list. Paused and finished editions are
left out. An edition counts until its last day has passed, and one without dates stays.

## Order

The first difference decides:

1. more different bands
2. more liked songs of these bands. One band counts at most 10 songs, and a band without a number counts 1
3. more shared genres
4. earlier first day, unknown dates last
5. name, in the order of the page language
6. slug

So many songs of one band never outweigh a second band. `lineupUnknown` uses the same order from the genres on.

The genres of the visitor are the five that most of the bands have in our catalogue, equal counts by name.
A band without genres there adds none. A missing genre, date or line-up stays unknown.

The related festivals of a festival page (`similarFestivals()` in `lib/planning.ts`) have their own order, but
count acts and genres in common with the same functions.

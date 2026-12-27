type Statement = { rank?: string; qualifiers?: object; references?: object[] };

/** The Spotify artist that `musicBrainzAnswer` names for a MusicBrainz ID. */
export const spotifyIdOf = (musicBrainzId: string) =>
  musicBrainzId.replaceAll("-", "").slice(0, 22);

/** An artist lookup with address relations, in the shape of the MusicBrainz web service. */
export const musicBrainzAnswer = (
  id: string,
  item: string,
  relations: [type: string, url: string, ended?: boolean][],
) => ({
  id,
  relations: [
    ["wikidata", `https://www.wikidata.org/wiki/${item}`],
    ["free streaming", `https://open.spotify.com/artist/${spotifyIdOf(id)}`],
    ...relations,
  ].map(([type, resource, ended = false]) => ({ type, ended, url: { resource } })),
});

/** An item with its statements, in the shape of the Wikidata action wbgetentities. */
export const wikidataAnswer = (
  item: string,
  musicBrainzId: string,
  statements: [property: string, value: string, details?: Statement][],
) => ({
  entities: {
    [item]: {
      claims: Object.fromEntries(
        Map.groupBy([["P434", musicBrainzId] as const, ...statements], ([property]) => property)
          .entries()
          .map(([property, group]) => [
            property,
            group.map(([, value, details]) => ({
              rank: "normal",
              mainsnak: { datavalue: { value } },
              ...details,
            })),
          ]),
      ),
    },
  },
});

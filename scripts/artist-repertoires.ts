import { database } from "../lib/database.ts";
import { db } from "../lib/db.ts";
import {
  backfillSpotifyRepertoires,
  countArtistRepertoires,
} from "../lib/catalog/artist-repertoire.ts";

// Reports how many artists have songs per provider. --backfill first reads the finished Spotify playlists.
const args = process.argv.slice(2);
if (args.length > 1 || (args[0] && args[0] !== "--backfill"))
  throw new Error("Only --backfill is supported");
try {
  const playlists = args[0] ? await backfillSpotifyRepertoires(database) : undefined;
  console.log(JSON.stringify({ playlists, repertoires: await countArtistRepertoires(database) }));
} finally {
  await db.$disconnect();
}

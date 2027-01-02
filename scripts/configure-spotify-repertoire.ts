import {
  configureSpotifyRepertoire,
  repertoireOptions,
} from "../lib/catalog/spotify-repertoire-repository.ts";
import { database } from "../lib/database.ts";
import { db } from "../lib/db.ts";

// Private stdin configuration; no catalogue identities, plans or providers changed.
const options = repertoireOptions(process.argv.slice(2));
const parts: Buffer[] = [];
let size = 0;
for await (const part of process.stdin) {
  size += part.length;
  if (size > 64 * 1024) throw new Error("Repertoire configuration too large");
  parts.push(part);
}
try {
  const profile: unknown = JSON.parse(Buffer.concat(parts).toString("utf8"));
  console.log(JSON.stringify(await configureSpotifyRepertoire(database, profile, options)));
} finally {
  await db.$disconnect();
}

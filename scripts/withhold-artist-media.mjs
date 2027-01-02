import { withholdArtistMedia } from "../lib/catalog/artist-media-publication.ts";
import { closeDatabase, database } from "../lib/database.ts";

const args = process.argv.slice(2);
/** @param {string} key */
const one = (key) =>
  args
    .find((arg) => arg.startsWith(`--${key}=`))
    ?.slice(key.length + 3)
    .trim();
const allow = args.includes("--allow");
const [slug, actorLabel, reason] = ["artist", "actor", "reason"].map(one);
if (!slug || !actorLabel || allow === Boolean(reason))
  throw new Error("--artist and --actor required, and either --reason or --allow");
try {
  const result = await withholdArtistMedia(database, { slug, actorLabel, reason: reason || null });
  console.log(JSON.stringify(result));
} finally {
  await closeDatabase();
}

import { databaseOf } from "../lib/database.ts";
import { db } from "../lib/db.ts";
import { readNearArtists } from "../lib/catalog/artist-near-names.ts";
import { addSeparateArtist } from "../lib/catalog/new-artist.ts";

const args = process.argv.slice(2);
/** @param {string} key */
const all = (key) =>
  args.filter((arg) => arg.startsWith(`--${key}=`)).map((arg) => arg.slice(key.length + 3));
if (args.some((arg) => !/^--(?:name|separate-from|actor|evidence)=/.test(arg)))
  throw new Error("Unknown option");
const [name] = all("name");
const [actorLabel] = all("actor");
const [evidence] = all("evidence");
if (args.length && (!name || !actorLabel || !evidence))
  throw new Error(
    "--name, --actor and --evidence required; without options the command only lists",
  );
try {
  const result = args.length
    ? await addSeparateArtist(db, {
        name,
        separateFrom: all("separate-from"),
        actorLabel,
        evidence,
      })
    : await readNearArtists(databaseOf(db));
  console.log(JSON.stringify(result, null, 2));
} finally {
  await db.$disconnect();
}

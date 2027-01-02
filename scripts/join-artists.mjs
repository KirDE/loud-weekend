import { database } from "../lib/database.ts";
import { db } from "../lib/db.ts";
import { joinArtists } from "../lib/catalog/join-artists.ts";

const args = process.argv.slice(2);
if (args.some((arg) => !/^--(?:(?:from|into|actor|evidence)=|apply$)/.test(arg)))
  throw new Error("Unknown option");
/** @param {string} key */
const one = (key) => args.find((arg) => arg.startsWith(`--${key}=`))?.slice(key.length + 3) ?? "";
const input = {
  from: one("from"),
  into: one("into"),
  actorLabel: one("actor"),
  evidence: one("evidence"),
};
if (Object.values(input).some((value) => !value.trim()))
  throw new Error("--from, --into, --actor and --evidence required");
try {
  console.log(
    JSON.stringify(await joinArtists(database, input, args.includes("--apply")), null, 2),
  );
} finally {
  await db.$disconnect();
}

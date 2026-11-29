import { registerOrganizerGuidance } from "../lib/sources/register-organizer-guidance.ts";

const flags = process.argv.slice(2);
const names = ["kind", "slug", "edition", "year", "source", "commit", "apply"];
if (flags.some((flag) => !names.some((name) => flag.startsWith(`--${name}=`))))
  throw new Error("Unknown organizer registration flag");
for (const name of names)
  if (flags.filter((flag) => flag.startsWith(`--${name}=`)).length > 1)
    throw new Error("Duplicate organizer registration flag");
const argument = (name) =>
  flags.find((flag) => flag.startsWith(`--${name}=`))?.slice(name.length + 3);
const { db } = await import("../lib/db.ts");
try {
  const result = await registerOrganizerGuidance(
    db,
    {
      kind: argument("kind"),
      festivalSlug: argument("slug"),
      editionId: argument("edition"),
      editionYear: Number(argument("year")),
      sourceUrl: argument("source"),
      commit: argument("commit"),
    },
    argument("apply"),
  );
  console.log(JSON.stringify(result));
} catch {
  // Do not print DB URLs, environment values or provider exceptions.
  console.error(
    "Organizer source registration failed; reconcile exact input/configuration before retrying.",
  );
  process.exitCode = 1;
} finally {
  await db.$disconnect();
}

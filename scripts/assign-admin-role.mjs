import { isOperatorEmail } from "../lib/admin-operator-identity.ts";
import { closeDatabase, database } from "../lib/database.ts";

const [emailArg, roleArg, confirmation] = process.argv.slice(2);
const email = emailArg?.trim().toLowerCase();
const roles = /** @type {const} */ (["USER", "EDITOR", "ADMIN"]);
const role = roles.find((name) => name === roleArg?.toUpperCase());
if (!email || !role || (confirmation && confirmation !== "--confirm")) {
  console.error(
    "Usage: npm run admin:assign-role -- user@example.com USER|EDITOR|ADMIN [--confirm]",
  );
  process.exit(2);
}
if (isOperatorEmail(email)) {
  console.error("Use admin-operator.mjs to manage the automation identity.");
  process.exit(2);
}
const { User } = database.orm.public;
try {
  const user = await User.where({ email })
    .include("googleIdentity")
    .include("passkeys", (passkey) => passkey.count())
    .first();
  if (!user) {
    console.error("No account uses this email address.");
    process.exitCode = 1;
  } else {
    const methods = [
      user.passwordHash && "password",
      user.passkeys && `passkeys (${user.passkeys})`,
      user.googleIdentity && "Google",
    ].filter(Boolean);
    console.log(`Account ID: ${user.id}`);
    console.log(`Created: ${user.createdAt.toISOString()}`);
    console.log(`Email confirmed: ${user.emailVerifiedAt?.toISOString() ?? "no"}`);
    console.log(`Sign-in methods: ${methods.join(", ") || "none"}`);
    console.log(`Role: ${user.role}, requested: ${role}`);
    if (confirmation) {
      await User.where({ id: user.id }).updateFirst({ role });
      console.log(`Role updated for ${user.email}: ${role}`);
    } else {
      console.error("Nothing is changed. Check this account, then repeat with --confirm.");
      process.exitCode = 2;
    }
  }
} finally {
  await closeDatabase();
}

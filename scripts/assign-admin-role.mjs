import { createPrismaClient } from "../lib/prisma-client.mjs";
import { isOperatorEmail } from "../lib/admin-operator-identity.ts";

const [emailArg, roleArg, confirmation] = process.argv.slice(2);
const email = emailArg?.trim().toLowerCase();
const roles = /** @type {const} */ (["USER", "EDITOR", "ADMIN"]);
const role = roles.find((name) => name === roleArg?.toUpperCase());
if (!email || !role || confirmation !== "--confirm") {
  console.error("Usage: npm run admin:assign-role -- user@example.com USER|EDITOR|ADMIN --confirm");
  process.exit(2);
}
if (isOperatorEmail(email)) {
  console.error("Use admin-operator.mjs to manage the automation identity.");
  process.exit(2);
}
const db = createPrismaClient();
try {
  const user = await db.user.update({
    where: { email },
    data: { role },
    select: { id: true, email: true, role: true },
  });
  console.log(`Role updated for ${user.email}: ${user.role}`);
} finally {
  await db.$disconnect();
}

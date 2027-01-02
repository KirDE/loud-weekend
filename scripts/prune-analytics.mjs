import { pruneAnalytics } from "../lib/analytics-retention.ts";
import { databaseOf } from "../lib/database.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";

const db = createPrismaClient();
try {
  console.log(
    JSON.stringify(await pruneAnalytics(databaseOf(db), process.env.ANALYTICS_RETENTION_DAYS)),
  );
} finally {
  await db.$disconnect();
}

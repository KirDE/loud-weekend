import { pruneAnalytics } from "../lib/analytics-retention.ts";
import { closeDatabase, database } from "../lib/database.ts";

try {
  console.log(JSON.stringify(await pruneAnalytics(database, process.env.ANALYTICS_RETENTION_DAYS)));
} finally {
  await closeDatabase();
}

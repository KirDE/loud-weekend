import { database, pool } from "../../lib/database.ts";
import { createPrismaClient, databases } from "./prisma-client.mjs";

/** Version 7 on the connections that the application uses in this process. */
export const db = createPrismaClient({ pool });
databases.set(db, database);

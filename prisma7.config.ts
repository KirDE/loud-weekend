import "dotenv/config";
import { defineConfig } from "@prisma/prisma7/config";

// Generation/builds need no database; migration commands require DATABASE_URL.
export default defineConfig({
  schema: "prisma/schema.prisma",
  datasource: { url: process.env.DATABASE_URL ?? "" },
});

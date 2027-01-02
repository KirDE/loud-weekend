import "dotenv/config";
import {
  defineConfig as definePostgresConfig,
  postgres15,
  postgresDriver,
  prisma7Schema,
} from "@prisma/orm-postgres/config";
import { definePrismaConfig } from "prisma/config";

// Prisma 8 reads the schema of version 7, which owns the migrations until every query has moved (#1524).
export default definePrismaConfig({
  orm: definePostgresConfig({
    contract: prisma7Schema("prisma/schema.prisma", {
      requiredCapabilities: [...postgres15, ...postgresDriver],
    }),
    output: "lib/contract",
    db: { connection: process.env.DATABASE_URL ?? "" },
  }),
});

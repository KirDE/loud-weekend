// Apart from database.ts, because that file loads Prisma 8, which takes half a second.
import type { JsonValue } from "@prisma/orm-postgres/contract-builder";
import contract from "./contract/contract.json" with { type: "json" };
import type { EnumValue } from "./database.ts";

const enums = contract.storage.namespaces.public.entries.native_enum;

/** All values of a PostgreSQL enum. */
export const enumValues = <Name extends keyof typeof enums>(name: Name) =>
  enums[name].members as unknown as readonly EnumValue<Name>[];

/** A PostgreSQL list column can hold null, and Prisma 8 shows that in its type. Version 7 hid it. */
export function listValues<T>(values: readonly (T | null)[] | null): T[] {
  return (values ?? []).filter((value) => value !== null);
}

/** The null of JSON for a required column. Prisma 8 stores a plain null as the NULL of the database. */
export const jsonNull = { toJSON: () => null } as unknown as JsonValue;

/** A statement that the program itself put together. Never pass a value of a request or a page. */
export function constantSql(text: string): TemplateStringsArray {
  return Object.assign([text], { raw: [text] });
}

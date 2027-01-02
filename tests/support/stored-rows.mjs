import contract from "../../lib/contract/contract.json" with { type: "json" };

const enums = contract.storage.namespaces.public.entries.native_enum;
const nativeEnums = Object.fromEntries(
  Object.entries(enums).map(([name, { members }]) => [name, { values: members }]),
);

/**
 * A Prisma 8 client without a database. Every query of a model finds the given rows, whatever its conditions:
 * the tests with a database check those. A model can also be a function that returns its rows at each read, or an
 * object of `rows` and of the methods that the test checks itself, such as `create`.
 * `raw` answers the raw queries and receives the bound values.
 */
export function storedRows(models = {}, raw = () => []) {
  const query = (model) => {
    const entry = models[model];
    const { rows, ...methods } =
      Array.isArray(entry) || typeof entry === "function" ? { rows: entry } : (entry ?? {});
    const all = async () => (typeof rows === "function" ? await rows() : rows) ?? [];
    const chain = new Proxy(
      {
        all,
        first: async () => (await all())[0] ?? null,
        groupBy: () => ({ aggregate: all }),
        ...methods,
      },
      { get: (reads, name) => reads[name] ?? (() => chain) },
    );
    return chain;
  };
  const columns = new Proxy({}, { get: () => ({}) });
  const sql = (_text, ...values) => {
    const statement = { values, returns: () => statement, returnsRow: () => statement };
    statement.affectedCount = () => statement;
    return Object.assign(statement, { build: () => statement });
  };
  const database = {
    orm: { public: new Proxy({}, { get: (_target, model) => query(model) }) },
    nativeEnums: { public: nativeEnums },
    sql: { public: new Proxy({}, { get: () => ({ columns }) }) },
    raw: { sql },
    query: async ({ values }) => raw(values),
    execute: async ({ values }) => raw(values),
    transaction: async (run) => run(database),
  };
  return database;
}

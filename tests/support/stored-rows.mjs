import contract from "../../lib/contract/contract.json" with { type: "json" };

const enums = contract.storage.namespaces.public.entries.native_enum;
const nativeEnums = Object.fromEntries(
  Object.entries(enums).map(([name, { members }]) => [name, { values: members }]),
);

/** The values of conditions like `row.key.in(keys)` and `row.day.gt(day)`. Any other condition counts as met. */
function listed(condition) {
  const values = {};
  const field = (name) =>
    new Proxy(
      { in: (list) => (values[name] = list), gt: (bound) => (values[name] = bound) },
      { get: (own, key) => own[key] ?? (() => ({})) },
    );
  try {
    condition(new Proxy({}, { get: (_row, name) => field(name) }));
  } catch {
    // For example a comparison of related rows.
  }
  return values;
}

/**
 * A Prisma 8 client without a database. Every query of a model finds the given rows, whatever its conditions:
 * the tests with a database check those. A model can also be a function that receives the plain conditions, and
 * for `in` and `gt` the list or bound of a field, and returns its rows at each read, or an object of `rows` and of the methods
 * that the test checks itself, such as `create`.
 * `raw` answers the raw queries and receives the bound values.
 */
export function storedRows(models = {}, raw = () => []) {
  const query = (model, conditions = {}) => {
    const entry = models[model];
    const { rows, ...methods } =
      Array.isArray(entry) || typeof entry === "function" ? { rows: entry } : (entry ?? {});
    const all = async () => (typeof rows === "function" ? await rows(conditions) : rows) ?? [];
    const chain = new Proxy(
      {
        all,
        first: async () => (await all())[0] ?? null,
        firstOrThrow: async () => {
          const [row] = await all();
          if (!row) throw new Error(`No row of ${model}`);
          return row;
        },
        groupBy: () => ({ aggregate: all }),
        where: (more) =>
          query(model, { ...conditions, ...(typeof more === "function" ? listed(more) : more) }),
        ...methods,
      },
      // Without the exception for "then", a test that awaits an unfinished query would hang.
      { get: (reads, name) => reads[name] ?? (name === "then" ? undefined : () => chain) },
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

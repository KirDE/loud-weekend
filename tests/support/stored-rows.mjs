/**
 * A Prisma 8 client without a database. Every query of a model finds the given rows, whatever its conditions:
 * the tests with a database check those. `raw` answers the raw queries and receives the bound values.
 */
export function storedRows(models = {}, raw = () => []) {
  const query = (model) => {
    const chain = new Proxy(
      { all: async () => models[model] ?? [], first: async () => models[model]?.[0] ?? null },
      { get: (reads, name) => reads[name] ?? (() => chain) },
    );
    return chain;
  };
  const columns = new Proxy({}, { get: () => ({}) });
  const sql = (_text, ...values) => {
    const statement = { values, returns: () => statement, returnsRow: () => statement };
    return Object.assign(statement, { build: () => statement });
  };
  return {
    orm: { public: new Proxy({}, { get: (_target, model) => query(model) }) },
    sql: { public: new Proxy({}, { get: () => ({ columns }) }) },
    raw: { sql },
    query: async ({ values }) => raw(values),
  };
}

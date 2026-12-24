# Dependency security maintenance

Keep the runtime on Prisma 6 while resolving its CLI-only transitive advisories.
`@prisma/config` is scoped to patched `deepmerge-ts` 8.0.2 via an npm override;
Prisma 6.19.3 otherwise still pins the vulnerable 7.x line. The public `deepmerge`
API used by config remains available. Remove the override after upstream supports
a patched version directly; do not migrate the database runtime to Prisma 7 only
to repair this CLI dependency.

Cheerio 1.2.0 and `cheerio-select` 2.1.0 still request the vulnerable `css-what` 6.x line,
and no 6.x fix exists. The `cheerio` npm override pins the patched `css-what` 8.1.0, which keeps
the parser API that `css-select` 5 uses. Selectors with an unescaped `{`, `}`, `@` or `(` at the
start of a name throw. After an update, run `tests/cheerio-css-what.test.mjs` and check
`npm ls css-what --all`. Remove the override once `cheerio-select` requests a patched version.

For updates, verify `npm ci`, Prisma generation/config loading, migration deploy,
the disposable PostgreSQL repository/lease/publication suites, build and browser
acceptance. Both workflows enforce `npm audit --audit-level=high`.

GitHub Actions are pinned to official release commits with human-readable
version comments. Upgrade setup-node/setup-python together with checkout;
legacy action bundles, rather than application imports, emitted the CI
`DEP0040` punycode warning.

Dependabot covers npm, GitHub Actions and the pinned Python requirements.
Python artifact updates must satisfy the native Python3.13 import and wheel-metadata
checks. Requests2.33/urllib3 2.8 are already deployed with that runtime; do not
restore the obsolete Python3.9 packaging gate or bypass Requires-Python checks.

# Dependency security maintenance

The Prisma CLI, client and PostgreSQL adapter share one pinned version; see the
[Prisma 7 release contract](../README.md#prisma-7-release-contract). npm overrides in
`package.json` keep patched `effect` and `mysql2` versions under the Prisma CLI. The
`deepmerge-ts` override only repeats the version that Prisma 7 already requests.
Remove an override after upstream requests a patched version directly.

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

# Code quality gates

Use the Node version in `.node-version` and the pinned Python 3.13 runtime dependencies in `requirements.txt`.
Install JavaScript dependencies with `npm ci`, then run:

```sh
npm run lint
node --test tests/line-length.test.mjs
npm run typecheck
npm run test:data
python3.13 -m unittest discover -s tests
npm run build
```

`npm run build` downloads the typefaces in `app/fonts.ts` from Google Fonts and fails when it cannot reach
`fonts.googleapis.com` and `fonts.gstatic.com`. `npm run dev` uses system fonts in that case.

The Quality workflow runs independent jobs on pull requests and on pushes to `main`:

- `lint`: lint, line-length and dependency audit.
- `core`: TypeScript and fast authentication and locale tests. No database, provider services, Python or build.
- `fixture-tests`: offline JavaScript/TypeScript and Python regression suites, including recipe fixtures.
  `npm run test:data` selects every `tests/*.test.{mjs,ts,tsx}` file except `*.e2e.test.*`.
- `integration-tests`: disposable PostgreSQL, local app/API and worker tests, including mocked Spotify and YouTube.
  Start a new `*.e2e.test.*` or `tests/integration/` file with the line `// test-suite: catalog-db`, or with another
  suite from `scripts/run-test-suite.mjs`, and `npm run test:catalog-db` runs it.
  `tests/test-selection.test.mjs` fails while no job runs the file.
  The stored parser tests run at the same time, and `tests/support/file-database.ts` gives each file its own
  copy of the migrated database. On branches `tests/support/warm-recipe-sandbox.mjs` also lets one worker process
  run several programs, each in a new QuickJS runtime. It replaces the process after a failed run. Runs on `main`,
  production and the tests of the sandbox itself start a new process for every program.
- `release-tests`: build, container and archive checks, and a check of every language against a seeded disposable database.
  It also limits [the size of the HTML and the style sheets](performance/catalogue-mobile.md#size-of-the-html)
  with a large catalogue.
- `browser-tests`: Playwright `@smoke` tests in the pinned image: keyboard and mobile behavior, catalogue
  navigation and local plan persistence, locale preference, account sign-out and the admin role boundary.
  Tests use disposable fixtures, not production catalogue facts or provider calls. After applying migrations
  and running `npm run test:seed` on a disposable local DB, run `npm run test:browser:smoke` for the same
  selection or `npm run test:admin:e2e` for the complete browser suite. The detailed suite is no longer
  a merge prerequisite; run relevant specs explicitly when changing those flows.

A new database test must pass twice in a row on the same database, also after an aborted run:

- Check the connection first with `requireLocalDisposableDatabase` from `tests/support/disposable-db.ts`. It fails
  and names the missing variable. Do not skip a test because its variable is missing.
- Build each unique value, such as a slug, an email address or a `sourceId`, from a fixed prefix and `randomUUID()`.
- Delete the rows with this prefix before the test creates new ones, and again in `finally` or `test.after`.
  Do the same with a row that has a fixed key, such as an `OperationalState` entry.
- Publications and audit entries are append-only and remain. Count only the entries of your own rows, or compare
  the number with the number before the test.

The `test-and-build` check fails if any of these jobs fails, is cancelled or is skipped. A ruleset on GitHub
requires it from GitHub Actions before a change can enter `main`, and nobody can bypass it. The branch may be
behind `main`. Quality therefore runs again for the merged commit, and the
[deployment](production-deployment.md#automatic-container-release-and-migrations) waits for that run.
Do not treat missing runs as author defects; investigate the trigger/token/event and repair or rerun the same PR
without bypassing current-head checks.

- `lint:js`: oxlint correctness checks; warnings fail the gate. `import/no-cycle` rejects modules that import each
  other. Move the shared code to its own module; do not hide the cycle behind a dynamic import. Type-only imports
  are allowed.
- `lint:css` (also available as `csslint`): Stylelint with the standard modern-CSS rules. The obsolete `csslint`
  package cannot parse this application's custom properties; it is deliberately not used.
  Colour values belong in `app/tokens.css`; Stylelint rejects them elsewhere (see
  [visual direction](design/visual-direction.md#tokens)).
- `lint:format`: Prettier check is part of required `npm run lint`, with the same JS/JSX/MJS/CJS/TS/TSX/MTS/CTS/CSS
  coverage as `npm run format`; formatting drift fails CI.
  `.gitattributes` checks text out with LF even when `core.autocrlf=true`, the usual Git for Windows setting.
  A worktree created before that rule keeps its CRLF files: create a new one, or commit your work and run
  `git rm -rq --cached . && git reset --hard`. Recorded pages in `tests/fixtures/` keep their original bytes.
- `lint:lines`: every maintained JS/TS/TSX/CSS/Python/shell/workflow/Prisma source line is at most 120 characters.
  Extensionless deployment executables are included. Tabs count as four columns, and Unicode code points count
  once. Both tracked and new untracked source files are checked. There is no legacy baseline or changed-lines gate.
- `npm run format`: Prettier with a 100-column target leaves room for the strict 120-character limit. Python was
  formatted with Ruff at 100 columns; ordinary formatter targets are not substitutes for the hard lint check.

Immutable applied SQL migration history is not rewritten: doing so would invalidate deployment checksums.
Lockfiles, external/vendor payloads and isolated source-data formats are not maintained application source.
Executable fixtures (including Python provider mocks) are maintained source and are checked.
New schema migrations must remain structural and new source must satisfy the same quality rules.
`prisma/schema.prisma` must describe the migrated database, otherwise the next generated migration also contains
unrelated statements. `integration-tests` compares the two; run the same check on a migrated disposable database:

```bash
npx prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script |
  diff -B -I '^--' prisma/pending-drops.sql -
```

Exit code 1 lists the differences. Correct the schema when the database is right, and add a migration when it is not.
`prisma/pending-drops.sql` is the only exception: the exact statements for the table and columns that the code no
longer uses and a later release drops. Leave them out of any other generated migration. The migration that drops
them deletes the file and replaces `--script` and the `diff` with `--exit-code`.
Prisma does not compare partial indexes, check constraints, triggers, deferrable keys and index operator
classes. Only the migrations define them.

`npm run typecheck` checks the TypeScript files first and then the plain JavaScript in `scripts/` and `lib/` with
`tsconfig.scripts.json`. These modules run with plain Node, so write their types as JSDoc comments. A new file is
checked by default. `exclude` in that project is the only list of files that are not checked yet: fix the messages
of a file, then delete its line. Do not add new files to it or use `@ts-nocheck`. Do not keep a `.d.mts` file next
to a checked module: TypeScript would compare the importers with that file instead of the code.

`tests/domain-boundary.test.ts` type-checks the modules the importer can load and rejects a decision that
compares a festival, edition or source with a literal name, identifier or address. Put such a rule into the
stored recipe or its approved settings.

Intentional late CSS cascade overrides have narrowly scoped duplicate-selector and descending-specificity
annotations that identify the earlier selector. Selector/declaration ordering is preserved; the rules remain
enabled for new code. Oxlint correctness defaults remain enabled; Map iteration snapshots have an exact-line
exception because deleting and reinserting keys during live iteration would revisit the inserted entries. C0-control rejection
regexes have local, documented oxlint annotations. Do not add blanket suppressions or exclude production folders.
Source-based tests parse CSS declarations in their media-query context and normalize escaped shell continuations;
formatting must not change the safety contract or weaken test assertions.

`AGENTS.md` contains the repository-wide data-origin, publication, provider, privacy and review/release contract.
A clean lint result does not prove data provenance, behavior, current-head Codex Review or live deployment.

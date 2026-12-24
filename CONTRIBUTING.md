# Contributing

This page is for people who send a change from a fork. The linked documents contain the rules, and they are binding.

## Your steps

1. Read [AGENTS.md](AGENTS.md). Its rules apply to people and to coding agents.
2. Start the site on your computer with the [local setup](README.md#web-app).
3. Make your change in a branch of your fork. Follow the [development workflow](docs/development-workflow.md).
4. Run lint and the tests for your change. The [code quality guide](docs/code-quality.md) lists the commands.
5. Open a pull request against `main` and fill in the [template](.github/pull_request_template.md).
6. Fix or answer every review finding in the same pull request.

Report a security problem only as [SECURITY.md](SECURITY.md) describes, never in a public issue or pull request.

## What the maintainer does

AGENTS.md also describes these steps. For a change from a fork, the maintainer does them:

- set the labels of issues and pull requests
- request the Codex review, and request it again after your fixes
- merge the pull request after the checks and the review of its latest commit are complete
- release the change to <https://loudweekend.eu> and check the release

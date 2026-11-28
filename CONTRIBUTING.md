# Contributing

Thanks for helping. A Korean version is in [CONTRIBUTING.ko.md](CONTRIBUTING.ko.md). If the two differ, this file wins.

## Setup

Install and check commands are in [AGENTS.md](AGENTS.md#commands). `npm ci` also installs the pre-commit hook in [`lefthook.yml`](lefthook.yml). CI runs the same checks on every pull request.

## Branches, commits and pull requests

Follow the [working rules](AGENTS.md#working-rules). On top of those:

- Name the branch `<type>/<issue>-<short-title>`, for example `feat/12-run-queue`.
- Use [Conventional Commits](https://www.conventionalcommits.org/) for commit messages and PR titles: `<type>(<area>): <summary>`. The types match the `type:*` labels, plus `fix`, `test` and `refactor`.
- Fill in the [pull request template](.github/pull_request_template.md) and link the issue with `Closes #N`.

Spec changes follow [`docs/adr/README.md`](docs/adr/README.md).

## Adding a driver

To be written once the driver interface lands.

## Reporting problems

- A bug: open a [bug report](https://github.com/seungdeok/screenfarm/issues/new?template=bug.yml).
- A security problem: don't open a public issue. See [SECURITY.md](SECURITY.md).

## Code of conduct

This project follows the [Code of Conduct](CODE_OF_CONDUCT.md).

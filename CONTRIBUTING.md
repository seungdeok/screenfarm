# Contributing

Thanks for helping. A Korean version is in [CONTRIBUTING.ko.md](CONTRIBUTING.ko.md). If the two differ, this file wins.

## Development setup

You need Node 26 (see `.nvmrc`) and npm.

```sh
npm ci
npm run typecheck
npm run lint
npm test
npm run build
```

`npm ci` also installs a [lefthook](https://lefthook.dev/) pre-commit hook that runs typecheck and lint. CI runs all of the above on every pull request.

## Branches, commits and pull requests

- Start from an issue. One issue, one branch, one PR.
- Name the branch `<type>/<issue>-<short-title>`, for example `feat/12-run-queue`.
- Use [Conventional Commits](https://www.conventionalcommits.org/) for commit messages and PR titles: `<type>(<area>): <summary>`. The types match the `type:*` labels (`feat`, `docs`, `ci`, `build`, `chore`, plus `fix`, `test` and `refactor`).
- Write tests first for behavior changes.
- Fill in the [pull request template](.github/pull_request_template.md) and link the issue with `Closes #N`.
- Everything in the repo and on GitHub is in English, except `*.ko.md` files. When you change an English doc that has a `.ko.md` twin, update both in the same PR. `test/docs.test.ts` checks that the twins exist.

## Changing the spec

[`docs/spec/SPEC.md`](docs/spec/SPEC.md) changes only through an ADR. Write the ADR first, in the same PR as the spec change. See [`docs/adr/README.md`](docs/adr/README.md). `test/adr.test.ts` checks ADR numbering and titles.

## Adding a driver

To be written once the driver interface lands.

## Reporting problems

- A bug: open a [bug report](https://github.com/seungdeok/screenfarm/issues/new?template=bug.yml).
- A security problem: don't open a public issue. See [SECURITY.md](SECURITY.md).

## Code of conduct

This project follows the [Code of Conduct](CODE_OF_CONDUCT.md).

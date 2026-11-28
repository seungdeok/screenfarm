# ADR rules

Architecture decisions live in `docs/adr/NNNN-title.md`. `test/adr.test.ts` keeps them numbered 0001..N with no gaps, keeps line 1 as `# ADR NNNN: ...`, rejects Korean translations of ADRs, and checks every ADR the spec links to exists.

## Sub-features

- `adr-numbering` no duplicates or gaps.
- `adr-title` first line matches the file number.
- `adr-no-ko` no `*.ko.md` in `docs/adr`.
- `adr-spec-links` links from `docs/spec/SPEC.md` resolve.

## How to get to it (user POV)

- Add or rename a file in `docs/adr/` and run `npm test`.

## Driving it with verify.sh

Preconditions:

- A launched run.

- **Rules hold.** `verify.sh check`. `test.log` lists the four ADR tests as passed.
- **Numbering bites.** Part of `verify.sh guards`: ADR 0003 renamed to `0004-dup-…`. `OK guard-adr-numbering` and its log shows `× are numbered 0001..N`.
- **Title and translation (manual).** In the scratch copy, change ADR 0006 line 1 to `# ADR 6: x` and run `npx vitest run test/adr.test.ts`; then add `docs/adr/0001-x.ko.md` and run it again. Each run fails on the named test. Reset afterwards.

## Gotchas

- Parallel branches can both add the same number; whoever merges second renumbers (see `docs/adr/README.md`).

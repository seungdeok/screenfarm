# Core purity guards

Code in `packages/core/src` can't use Node APIs or ambient time, timers, network or randomness. Biome and the TypeScript config each stop it, and `test/purity.test.ts` proves both still work.

## Sub-features

- `purity-biome` Biome flags `node:*`, `ws`, `@screenfarm/*` imports and `Date`, timers, `fetch`, `process`, `crypto`, `performance` in core only.
- `purity-types` core compiles without Node types, so `process`/`setTimeout` don't exist there.

## How to get to it (user POV)

- Write such code in `packages/core/src` and run `npm run lint` or `npm run typecheck`.
- `npm test` runs `test/purity.test.ts`.

## Driving it with verify.sh

Preconditions:

- A launched run (`verify.sh launch`).

- **Guards hold.** Run `verify.sh check`. `OK test` and `test.log` lists both purity tests as passed.
- **Types guard bites.** Part of `verify.sh guards`: base `types` set to `["node"]`. `OK guard-core-node-types` and its log shows `× tsc rejects Node globals`.
- **Biome guard bites.** Part of `verify.sh guards`: `overrides` removed from `biome.json`. `OK guard-biome-override` and its log shows `× biome rejects Node imports`.

## Gotchas

- TypeScript 7 already defaults `types` to `[]`, so deleting the line changes nothing; the guard that matters is "nobody adds Node types". That's what the mutation tests.
- `biome lint --stdin-file-path` prints nothing in Biome 2.6.9; the test lints real probe files instead.

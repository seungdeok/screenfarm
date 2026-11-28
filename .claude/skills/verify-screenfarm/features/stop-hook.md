# Stop hook

When a Claude Code turn ends in this repo, `.claude/settings.json` runs typecheck, lint and test through `scripts/with-repo-node.sh`. If any fails, the hook exits 2 and the turn is blocked with the output.

## Sub-features

- `hook-node` the hook picks the `.nvmrc` Node even when another manager's Node is first on PATH.
- `hook-pass` a clean tree exits 0.
- `hook-block` a failing check exits 2.

## How to get to it (user POV)

- Finish any Claude Code turn in the repo.
- Or run the command from `.claude/settings.json` by hand.

## Driving it with verify.sh

Preconditions:

- A launched run.

- **Clean tree passes.** `verify.sh hook`. `OK stop-hook-clean`; the command it ran is in `stop-hook-command.txt`.
- **Failure blocks.** Same step adds a badly formatted file. `OK stop-hook-blocks-on-lint (expected fail, exit 2)`.
- **Real shell (manual).** From the user's own shell (fnm ahead of nvm on PATH) run `sh -c "$(cat .omc/verify/<run-id>/stop-hook-command.txt)"` in the repo. Exit 0.

## Gotchas

- With fnm first on PATH, `nvm use` reports success but `node` stays fnm's; the script puts the resolved Node directory first instead.
- nvm's and fnm's Node 26 have different CPUs here (x64 vs arm64). The hook uses nvm's when both exist; `node_modules` must be installed by the same one (`verify.sh doctor`).

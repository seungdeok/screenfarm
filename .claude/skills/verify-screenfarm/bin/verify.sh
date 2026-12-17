#!/usr/bin/env bash
# Drive the real screenfarm toolchain in a scratch copy and record evidence.
# Usage: verify.sh doctor | all | launch | check | guards | hook | cleanup
# A run is identified by VERIFY_RUN_ID (default: the last run, or a new timestamp for `all`/`launch`).
set -u

REPO=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
STATE="$REPO/.omc/verify"
mkdir -p "$STATE"

new_run() { RUN_ID=$(date +%Y%m%d-%H%M%S); echo "$RUN_ID" >"$STATE/LAST"; }
load_run() { RUN_ID=${VERIFY_RUN_ID:-$(cat "$STATE/LAST" 2>/dev/null)}; [ -n "$RUN_ID" ] || { echo "no run; use: verify.sh all" >&2; exit 1; }; }
paths() {
	EVID="$STATE/$RUN_ID"
	SCRATCH="${TMPDIR:-/tmp}/screenfarm-verify-$RUN_ID"
	mkdir -p "$EVID"
	SUMMARY="$EVID/SUMMARY.txt"
}

FAILS=0
# step <name> <expect: pass|fail> <dir> <cmd...>: run cmd, save transcript, compare with the expectation.
step() {
	local name=$1 expect=$2 dir=$3; shift 3
	local log="$EVID/$name.log"
	{ echo "\$ (cd $dir && $*)"; echo; } >"$log"
	(cd "$dir" && "$@") >>"$log" 2>&1
	local code=$?
	echo "exit=$code" >>"$log"
	local got=pass; [ "$code" -ne 0 ] && got=fail
	if [ "$got" = "$expect" ]; then
		echo "OK    $name (expected $expect, exit $code)" | tee -a "$SUMMARY"
	else
		echo "FAIL  $name (expected $expect, exit $code) -> $log" | tee -a "$SUMMARY"
		FAILS=$((FAILS + 1))
	fi
}

withnode() { "$SCRATCH/scripts/with-repo-node.sh" "$@"; }

# The web driver e2e tests need a real Chromium: CHROMIUM_PATH, else Playwright's cached headless shell.
if [ -z "${CHROMIUM_PATH:-}" ]; then
	CHROMIUM_PATH=$(ls -d "$HOME"/Library/Caches/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-*/chrome-headless-shell \
		"$HOME"/.cache/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-*/chrome-headless-shell 2>/dev/null | tail -1)
fi
export CHROMIUM_PATH

doctor() {
	# Read-only: is the checkout usable with the .nvmrc Node, and do installed native packages match its CPU?
	local nodebin arch plat ok=0
	nodebin=$("$REPO/scripts/with-repo-node.sh" node -p process.execPath)
	arch=$("$REPO/scripts/with-repo-node.sh" node -p process.arch)
	plat=$("$REPO/scripts/with-repo-node.sh" node -p process.platform)
	echo "repo:   $REPO"
	echo "node:   $("$REPO/scripts/with-repo-node.sh" node -v) ($arch) at $nodebin, .nvmrc wants $(cat "$REPO/.nvmrc")"
	for pkg in "@typescript/typescript-$plat-$arch" "@biomejs/cli-$plat-$arch"; do
		if [ -d "$REPO/node_modules/$pkg" ]; then echo "native: $pkg present"; else echo "native: $pkg MISSING (node_modules was installed by a different Node/CPU; rerun npm ci with this Node)"; ok=1; fi
	done
	if [ -x "$CHROMIUM_PATH" ]; then echo "chromium: $CHROMIUM_PATH"; else echo "chromium: MISSING (set CHROMIUM_PATH, or run npx playwright install chromium-headless-shell)"; ok=1; fi
	return $ok
}

launch() {
	# Scratch copy of the working tree (uncommitted changes included), its own git repo and node_modules.
	rm -rf "$SCRATCH"
	# Skip whatever git ignores here (.gitignore, .git/info/exclude, global excludes), so local
	# leftovers like editor caches stay out while uncommitted work is still copied.
	(cd "$REPO" && git ls-files --others --ignored --exclude-standard --directory | sed 's|^|/|') >"$EVID/rsync-excludes.txt"
	rsync -a --exclude-from "$EVID/rsync-excludes.txt" --exclude node_modules --exclude .git --exclude dist --exclude '*.tsbuildinfo' --exclude .omc "$REPO/" "$SCRATCH/"
	(cd "$SCRATCH" && git init -q && git add -A && git -c user.email=verify@local -c user.name=verify commit -qm base)
	step install pass "$SCRATCH" withnode npm ci --ignore-scripts --no-audit --no-fund
}

check() {
	step typecheck pass "$SCRATCH" withnode npm run typecheck
	step lint pass "$SCRATCH" withnode npm run lint
	step build pass "$SCRATCH" withnode npm run build
	step test pass "$SCRATCH" withnode npm test
	step test-e2e pass "$SCRATCH" withnode npm run test:e2e
}

reset_scratch() { (cd "$SCRATCH" && git checkout -q -- . && git clean -fdq -e node_modules); }

guards() {
	# Break each guard on purpose; the matching check must fail. The scratch copy is reset after each.
	sed -i.bak 's/"types": \[\]/"types": ["node"]/' "$SCRATCH/tsconfig.base.json"
	step guard-core-node-types fail "$SCRATCH" withnode npx vitest run test/purity.test.ts
	reset_scratch
	(cd "$SCRATCH" && withnode node -e 'const fs=require("fs"),c=JSON.parse(fs.readFileSync("biome.json"));delete c.overrides;fs.writeFileSync("biome.json",JSON.stringify(c))')
	step guard-biome-override fail "$SCRATCH" withnode npx vitest run test/purity.test.ts
	reset_scratch
	echo 'export const x: number = "s";' >"$SCRATCH/test/__bad.ts"
	step guard-test-typecheck fail "$SCRATCH" withnode npm run typecheck
	reset_scratch
	rm "$SCRATCH/CONTRIBUTING.ko.md"
	step guard-docs-ko-twin fail "$SCRATCH" withnode npx vitest run test/docs.test.ts
	reset_scratch
	if [ -d "$SCRATCH/docs/adr" ]; then
		f=$(ls "$SCRATCH"/docs/adr/0003-*.md)
		mv "$f" "${f/0003-/0004-dup-}"
		step guard-adr-numbering fail "$SCRATCH" withnode npx vitest run test/adr.test.ts
		reset_scratch
	fi
}

hook() {
	# Run the committed Stop hook command the way Claude Code does, from a bare PATH, inside the scratch copy.
	local cmd
	cmd=$(cd "$SCRATCH" && withnode node -p 'require("./.claude/settings.json").hooks.Stop[0].hooks[0].command')
	echo "$cmd" >"$EVID/stop-hook-command.txt"
	# A bare PATH, plus ffmpeg, which the recording tests need and nvm doesn't provide.
	local path=/usr/bin:/bin
	command -v ffmpeg >/dev/null && path="$path:$(dirname "$(command -v ffmpeg)")"
	step stop-hook-clean pass "$SCRATCH" env -i HOME="$HOME" PATH="$path" sh -c "$cmd"
	echo 'let  x = 1' >"$SCRATCH/packages/server/src/__lint_probe.ts"
	step stop-hook-blocks-on-lint fail "$SCRATCH" env -i HOME="$HOME" PATH="$path" sh -c "$cmd"
	reset_scratch
}

cleanup() { rm -rf "$SCRATCH"; echo "removed $SCRATCH; evidence kept in $EVID"; }

cmd=${1:-}
case "$cmd" in
	doctor) doctor ;;
	all)
		new_run; paths
		echo "run $RUN_ID  evidence: $EVID" | tee "$SUMMARY"
		doctor >"$EVID/doctor.txt" 2>&1 || { echo "FAIL  doctor -> $EVID/doctor.txt" | tee -a "$SUMMARY"; FAILS=$((FAILS + 1)); }
		launch; check; guards; hook; cleanup
		echo "failures: $FAILS" | tee -a "$SUMMARY"
		[ "$FAILS" -eq 0 ] ;;
	launch) new_run; paths; launch ;;
	check | guards | hook) load_run; paths; "$cmd"; [ "$FAILS" -eq 0 ] ;;
	cleanup) load_run; paths; cleanup ;;
	*) sed -n '2,4p' "$0"; exit 2 ;;
esac

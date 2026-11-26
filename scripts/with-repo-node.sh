#!/bin/sh
# Run a command on the Node version from .nvmrc, using nvm or fnm if one is installed.
want=$(cat "$(dirname "$0")/../.nvmrc")
bin=""
if [ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]; then
	. "${NVM_DIR:-$HOME/.nvm}/nvm.sh"
	bin=$(nvm which "$want" 2>/dev/null)
fi
if [ -z "$bin" ] && command -v fnm >/dev/null 2>&1; then
	bin=$(fnm exec --using="$want" -- node -p process.execPath 2>/dev/null)
fi
[ -n "$bin" ] && PATH="$(dirname "$bin"):$PATH"
exec "$@"

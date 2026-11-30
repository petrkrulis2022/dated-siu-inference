#!/usr/bin/env bash
# Starts the private chat transcript viewer (cli/transcripts.ts) on 127.0.0.1 with Node 22 from
# nvm, which wrangler needs. Reads the chat's database under your own Cloudflare login (npx wrangler
# whoami); writes nothing.
set -euo pipefail
export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
# shellcheck disable=SC1091
. "$NVM_DIR/nvm.sh" >/dev/null
nvm use 22 >/dev/null
cd "$(dirname "$0")/.."
exec pnpm exec tsx cli/transcripts.ts "$@"

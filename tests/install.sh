#!/usr/bin/env bash
set -euo pipefail
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
npm pack --silent --pack-destination "$work"
npm install --global --prefix "$work" --no-audit --no-fund "$work"/*.tgz
ln -s "$PWD/../term2/dist/web.js" "$work/bin/term2-web"
export PATH="$work/bin:$PATH"
term2-connect --help
export TERM2_TEST_INSTALLED_CLI="$work/bin/term2-connect"
npm run test:self-host

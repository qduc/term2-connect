#!/usr/bin/env bash
set -euo pipefail
if [[ -d node_modules/.lab/usr/bin ]]; then
  export PATH="$PWD/node_modules/.lab/usr/bin:$PATH"
  export LD_LIBRARY_PATH="$PWD/node_modules/.lab/usr/lib/x86_64-linux-gnu${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
fi
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export HOME="$work" XDG_CONFIG_HOME="$work/config" XDG_DATA_HOME="$work/data"
export ACME_EMAIL=ops@example.org CONNECT_UPSTREAM=127.0.0.1:18790 CONNECT_DOMAIN=127.0.0.1:18443
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost -addext subjectAltName=IP:127.0.0.1 -keyout "$work/key" -out "$work/cert" 2>/dev/null
# Add a throwaway certificate to the real ingress config, never request a public one.
awk -v base="$work" '/^\{\$CONNECT_DOMAIN\}/ {print;print "  tls " base "/cert " base "/key";next} {print}' deploy/Caddyfile | tee "$work/Caddyfile" >/dev/null
execpath="$PWD/tests/ingress.mts"
timeout 30 unshare -Urnpf --mount-proc --kill-child bash --norc -ec '
  ip link set lo up
  cd "$HOME"
  caddy run --config Caddyfile --adapter caddyfile &
  turnserver -n --stun-only --no-cli --no-tls --no-dtls --no-tcp --no-software-attribute --relay-threads=1 --listening-ip=127.0.0.1 --relay-ip=127.0.0.1 --pidfile="$HOME/stun.pid" --log-file="$HOME/stun.log" >/dev/null &
  node "$1"
' lab "$execpath"

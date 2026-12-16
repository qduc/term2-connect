#!/usr/bin/env bash
set -euo pipefail
umask 077
dir=$(mktemp -d)
trap 'rm -rf -- "$dir"' EXIT
origin=http://127.0.0.1:8790
action=(curl -fsS -H "Origin: $origin" -H 'X-Term2-Action: 1' -X POST)
docker compose exec -T connect node src/self-host.ts owner-code | tr -d '\n' | "${action[@]}" --data-binary @- -c "$dir/cookie" "$origin/auth/owner"
"${action[@]}" -b "$dir/cookie" "$origin/machines?name=example" | jq -e 'has("token")' >/dev/null
docker compose up -d --force-recreate --wait --wait-timeout 45
curl -fsS -b "$dir/cookie" "$origin/me" | jq -e '.machines[0].name == "example"'

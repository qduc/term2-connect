# Managed Connect releases

Production follows version tags on `main`. A plain push runs Verify only.
After merging, choose a **new, increasing** version (stable or preview).

```sh
git fetch origin main --tags
git tag v0.1.0-preview.2 origin/main
git push origin refs/tags/v0.1.0-preview.2
```

Check the tag run in GitHub Actions. All three CI jobs must pass. The
`Deploy to vul2` job checks ancestry and waits for public readiness with
the tagged revision at https://connect.term2.dev/healthz. Publish one tag at a
time. Only the highest version is eligible. Never move or reuse a tag.
A failed check can be rerun in Actions. A fix needs a new version.

## Direct connections

For `https://connect.term2.dev`, an unset or empty coordinator `STUN_URL`
defaults to `stun:stun.cloudflare.com:3478`. A configured endpoint takes
precedence. Set `STUN_URL=off` on the coordinator to disable this default.
Other origins retain opt-in STUN. The host can override its endpoint locally.

After rollout, reconnect the host and reload the browser. From a separate
network, open the computer and send a message. Check WebRTC diagnostics for
a connected candidate pair with traffic in both directions. A `srflx`
candidate indicates that address discovery worked. If neither peer gathers
one, check outbound UDP 3478 and any explicit STUN settings. A restrictive
NAT or firewall can still prevent direct traffic after discovery.

## Operator setup

The live managed Docker Compose installation is on Ora. The GitHub environment
and deploy job retain the historical vul2 name for authorization. Check DNS,
`deploy.live` and the running container before updating the operator. Keep
its Compose files and secrets private. No SSH key is delegated to Actions.
The operator installs this script separately after review. Running it
requires Python 3.10+, Git, Docker Compose v2+ and a public repository.
From the Connect checkout, copy the reviewed file with
`scp deploy/managed.py ora:term2-managed/managed.py`.

Run from ~/term2-managed. The script expects the existing project naming,
an edge image named term2-managed-edge and its matching release-<tag> context.
Keep `managed-ui.json` pinned to the approved Term2 2.8.0 browser export for
older hosts. Stage the verified Term2 `599af85` export (Assistant channels) as `managed-agent-ui.json`.
The operator checks both hashes before building the edge. Set
`CONNECT_LEGACY_UI=/app/ui-legacy.json` on the managed edge. Enable bounded
WebSocket fallback with `CONNECT_RELAY=1`. Keep a backup of the prior Compose
override and operator for rollback. When upgrading Term2, test both personal
host versions and update the export, checksum in managed.py, Dockerfile and CI
pin together. The operator's crontab runs the following each minute.

```sh
cd "$HOME/term2-managed" && /usr/bin/python3 managed.py
```

Output goes to the journal under term2-deploy. The agent uses a file lock
and verifies the GitHub push run for the tag and SHA, including the running
deployment job. It checks ancestry against a fresh clone of main, builds
the managed image, rechecks eligibility and switches just the edge service.
Connections may briefly reconnect. Only backward-compatible database
migrations are suitable. Restoring an image does not undo a migration.

## Recovery on Ora

```sh
cd ~/term2-managed
journalctl -t term2-deploy -n 60
docker compose ps
cat deploy.live
touch deploy.paused
python3 managed.py rollback
```

Use the last two commands only to pause and revert manually. A failed
switch or interrupted rollout already restores compose.previous.yaml and
pauses further upgrades. Check health before resuming. The deploy.live file
is the high-water mark, not necessarily the running version after rollback.
After resolving the cause, remove deploy.paused and publish a higher tag.
If staging failed before the switch, fix the build problem and rerun the
tag workflow. If a reused staging directory fails a bundle check, verify it is
not the running or rollback context and move it aside before retrying.
Keep the last working image. Monitor disk and builder cache.

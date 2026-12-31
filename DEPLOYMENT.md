# Account coordinator: staged operator guide

This guide is for **GitHub + PostgreSQL** (`deploy/compose.yaml`). For a single owner
without external identity or database services, see [SELF-HOST.md](SELF-HOST.md) and
the root `compose.yaml` instead. Do not mix volumes or environment files between modes.

This guide describes a **single-replica preview**. Staging and testing do
not authorize a deployment. The real DNS, VPS, GitHub OAuth and mobile carrier checks are
separate operator actions. Review [the trust boundaries](LOCAL-CONTROL.md) first.

## Topology

The coordinator VPS runs Caddy, a Node 24 account service and PostgreSQL 16. Caddy is the
only HTTP entry point. The application and database have **no published ports**. Optional
coturn provides STUN only on UDP 3478. Optional TURN uses a separately operated service. The user's separate development
machine runs `term2 --web` and `term2-connect serve` on loopback and makes an outbound
WSS connection. Do not expose ports 8787, 8788, 8790, PostgreSQL or the daemon's socket.

* The edge sees account IDs, host names, presence, enrollment codes and negotiation metadata.
  On an opted-in WebSocket connection it also forwards encrypted records. It stores no
  conversation history. It delivers browser code and approves account grants, so the
  operator remains trusted. Read [the fallback limits](LOCAL-CONTROL.md#account-connection-paths)
  and [configuration](SELF-HOST.md#optional-account-fallbacks) before enabling either path.
  For managed Compose mount any TURN secret into `edge` instead of `connect`.
* Use a dedicated origin and a private browser profile. Keep the allowlist small. Registration
  allows control of a coding agent; only enroll devices trusted to act as the host's owner.
* Keep the service single-replica. The global login and upgrade budgets (60 and 600 per
  minute) bound work but can be exhausted by one source. They do not replace an ingress
  abuse policy. No public availability target or independent penetration test is implied.

## Prepare without changing DNS or starting containers

1. On a trusted build machine with the matching Term2 distribution and dependencies, run
   `npm ci --include=dev`, `npm run verify`, `npm run verify:local`, `npm run test:accounts:term2`
   and `npm run export:ui`. `ui.json` must correspond to the code revision. It is ignored by
   Git. Transfer that artifact separately; don't copy a host home, device registry or provider
   configuration to the coordinator. The image only needs the exported UI, JS, SQL and Node
   dependencies. Rebuild the artifact for UI changes; export refuses to overwrite an existing file.
2. Choose one dedicated HTTPS origin, for example `https://connect.example.org`. The GitHub
   OAuth **App** callback is exactly `https://connect.example.org/auth/callback`. No repository
   scope is requested. Use numeric GitHub account IDs, not mutable logins. Use an OAuth app
   dedicated to this deployment. Never paste the client secret or server credentials into chat.
3. In the coordinator checkout, copy `deploy/example.env` to `deploy/.env` and replace all
   placeholders. Set `CONNECT_DOMAIN` to a hostname only, `ACME_EMAIL`, `GITHUB_CLIENT_ID`,
    and comma-separated `GITHUB_IDS`. To explicitly allow self-service registration for any
    GitHub user, set `GITHUB_IDS=all-github-users` instead. Use an allowlist until the
    production callback, tenant isolation and ingress limits have been verified. Missing
    or malformed policy is a startup error. Run `deploy/ops.sh prepare` once. This creates random
   PostgreSQL administrator and application passwords in an owner-only `deploy/secrets/`
   directory. Supply `deploy/secrets/oauth_secret` privately. The individual files need mode
   0444 **inside the 0700 directory** so the distinct container UIDs can read their selected
   read-only Compose secret mounts. Do not relax the directory permissions. Compose secrets
   are file mounts here, not an encrypted secrets manager.
4. Check `deploy/ops.sh check`. It requires Docker Engine with Compose v2. It doesn't start
   containers. Use `docker compose --env-file deploy/.env -f deploy/compose.yaml --profile stun config -q`
   to validate the optional profile. `npm run test:ingress` exercises the Caddyfile with a
   throwaway certificate, a harmless HTTP/WS fixture and a UDP STUN binding on loopback only.

## When deployment is authorized

* Configure DNS and allow TCP 80/443 for the dedicated hostname. Only if selecting STUN,
  use a DNS-only address for UDP 3478, set `STUN_URL=stun:stun.example.org:3478` on coordinator
  and host, and set `COMPOSE_PROFILES=stun` in `deploy/.env`. Restrict abuse and monitor UDP
  traffic. STUN can discover addresses even when the direct path is blocked.
* Run `deploy/ops.sh up` from the checkout. This builds and starts the stack, creates the
  database on first start and requests real certificates. `deploy/init-db.sh` creates the
  non-superuser application role on an **empty** data volume. Subsequent application starts
  apply checksum-checked SQL migrations transactionally; don't edit applied migrations.
  Keep the database credentials unchanged unless also rotating them in PostgreSQL.
* Check `deploy/ops.sh status`, HTTPS `/healthz` (expect 200 and `ready:true`), then
  `/account`. Sign in, register a host, and transfer its one-time-displayed token to a
  private `link.key` on the development machine (0600). Do not store it in shell history.
* On that separate machine, start its trusted Term2 web service as in the README. Launch
  `CONNECT_EDGE=https://connect.example.org CONNECT_TOKEN_FILE=/private/path/link.key node src/cli.ts serve`.
  `node src/cli.ts status` should show `online: true`. Register the local BFF via
  `node src/cli.ts enable dev http://127.0.0.1:8787`. Go to **My machines → Open** on the
  account page and enter the host's five-minute code. An account login alone is not device
  approval. Use the account page rather than the loopback-only terminal login for this mode.
* Removing a slot disconnects the registered host. Revoke device keys on the host separately.
  Treat a lost token as compromised: remove the slot and register a fresh one. To remove an
  operator, remove their ID and restart the edge. Do not reuse a slot for a different owner.

## Operations and recovery

Monitor public readiness, restart counts, disk use, backup age and certificate expiry.
Docker health status isn't an alerting service. Keep request logging off for OAuth query
strings, cookies, bearer headers, SDP and application content. Caddy handles TLS; never
publish the Node port to work around a failed certificate.

Run `deploy/ops.sh backup` to create a PostgreSQL custom-format archive under
`deploy/backups`. It excludes login attempts and browser sessions. The command checks
the archive table of contents. Run `deploy/ops.sh restore-check backups/FILE.dump` to
restore it into a disposable database, query registrations and drop **only that scratch
database**. Encrypt backups off-machine and schedule them separately; the script doesn't
upload, rotate or delete existing archives. A coordinator backup cannot recover host keys
or projects. Restoring an old registry can revive revoked token hashes: reconcile grants
and rotate affected host tokens before reconnecting.

For a failed rollout, stop ingress, retain the data volume, and redeploy the previous
build and UI only if its schema remains compatible. Otherwise restore into a fresh isolated
database first and validate it before cutover. Never use `down --volumes` on live storage.
No production restore or destructive rollback is automated.

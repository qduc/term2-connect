# Self-host Term2 Connect

The coordinator introduces devices. Your development host runs Term2 and owns tool
permissions, transcripts and provider credentials. The single-owner edition uses the
same protocol and session controls as the GitHub-backed edition, without an external
identity provider. This preview has been exercised in a local lab, not on a public VPS.

## 1. Start one coordinator

Use Docker Compose v2 with BuildKit. Run from the root of this repository:

```sh
docker compose up --build -d --wait
docker compose exec connect node src/self-host.ts owner-code
```

The first build fetches a pinned Term2 revision and builds the browser UI. The resulting
service does not need a Term2 checkout, a GitHub account or a separate database server.
It serves `http://127.0.0.1:8790/account` on the coordinator computer. The coordinator
is not an agent host. Running it alone will not execute tasks.

Enter the printed code in the browser on that computer. It is valid once for five minutes.
A fresh code replaces the previous one. Only a trusted administrator with container access
can issue codes. Don't post one in an issue, URL or chat. There is no default password or
first-visitor setup screen. No periodic login to our servers is required.

**Using a different computer?** Put your own trusted HTTPS reverse proxy in front of
the loopback port. Set `CONNECT_ORIGIN=https://connect.your-domain.example` in the root
`.env` file before starting. Use the exact origin, without a trailing slash. Preserve the
Host and Origin headers and WebSocket upgrades, and route both `/host` and `/connect/signal`.
Keep port 8790 private. Never expose the Term2 web or daemon listeners. Optional `STUN_URL`
accepts `stun:hostname:port`; supply your own on both the coordinator and host if needed.
Manual pairing uses direct WebRTC. Compatible personal servers can also use the
[optional account fallbacks](#optional-account-fallbacks). Use a dedicated browser
origin. Only trust an operator who can both deliver the browser code and admit your
account. Do not use untrusted shared machines for the loopback setup.

**Without Docker:** install Node 24 and `npm ci --include=dev`. With a trusted Term2 build
as described in README.md, use `npm run export:ui`, `npm run self-host`, then run
`node src/self-host.ts owner-code` in another terminal. State defaults to
`~/.term2-coordinator/`. Override with `CONNECT_DATA` (private owner-only directory),
`CONNECT_UI` (trusted exported JSON), `PORT` and `CONNECT_ORIGIN`. Use the same data
directory for the server and administrative commands.

### Optional account fallbacks

The packaged self-host image includes the 2.8.0 browser for older personal
servers. For source deployments, set `CONNECT_LEGACY_UI` to a trusted older
browser export alongside the current `CONNECT_UI`. The coordinator selects
the browser at page load based on the connected host's advertised support
for the compact view. Reload after upgrading the host.

Use a compatible personal server enrolled with `term2 --login-connect` or the
interactive registration in `term2 --remote`. The manual device flow in section 2
remains direct-only. Both Compose files pass the following settings to their
coordinator. Leave them unset for direct WebRTC only.

| Setting | Effect |
| --- | --- |
| `CONNECT_RELAY=1` | Permit encrypted WebSocket fallback on the existing HTTPS origin. The source checkout needs `npm run build:relay` after installing dev dependencies. The Docker build includes this asset. |
| `TURN_URLS` | One to eight comma-separated endpoints. Examples are `turn:relay.example.org:3478?transport=udp`, `turn:relay.example.org:3478?transport=tcp` and `turns:relay.example.org:443?transport=tcp`. |
| `TURN_SECRET_FILE` | Path **inside the coordinator** to a read-only file with the TURN REST shared secret, at least 32 bytes after trimming. Set both TURN settings together. |

Provision your own TURN service. Use a high-entropy randomly generated secret
and share it only with the coordinator and TURN service. With Compose, add a
private secret mount in a local override for `connect` (or `edge` for the managed
stack). The path setting alone does not mount a file. Keep clocks synchronized.
The STUN profile does not allocate TURN relays. TURN credentials can be used
outside the page during their validity period. Enforce destination restrictions,
aggregate bandwidth and allocation limits at TURN, including blocking access to
internal services. Give relay listeners a separate address from an HTTPS listener
when both need TCP 443.

The browser tries direct, then configured TURN, then enabled WebSocket. WebSocket
needs a working HTTPS upgrade and a proxy that preserves long-lived connections.
There is no guaranteed path through every network. A compatible personal server
can opt out with `TERM2_CONNECT_DIRECT_ONLY=1` in its environment. A matching web
UI shows the selected path in the computer menu. Older pinned UI builds may only
show connection status. Use **Test connection** on the account page to inspect
negotiation without starting a chat.

Read [transport limits and recovery](LOCAL-CONTROL.md#account-connection-paths)
before enabling either relay. Plan for the entire encrypted conversation to cross
the selected relay while direct connectivity is unavailable. The coordinator can
see timing and sizes. It must be trusted to deliver the browser code.

## 2. Attach a development host

Choose **Add** on the account page. Save the displayed one-time-visible token to a
private file on the host, e.g. `~/.config/term2/link.key` (mode 0600). This is a reusable
link credential. It is different from the owner login code and the browser pairing code.

Install Node 24, Term2 with its web client, and this checkout alongside it. From the
Connect checkout on your **development machine**:

```sh
npm ci --omit=dev
node src/cli.ts link http://127.0.0.1:8790 < ~/.config/term2/link.key
```

Use the coordinator's **HTTPS origin instead** if it isn't on this same computer.
`link` refuses to replace an existing configuration. No token goes in command arguments.
The connector discovers a sibling `../term2/dist` or a `term2` symlink (also `term2-web` on older releases) in PATH.
For a nonstandard installation, set `TERM2_DIST` to the trusted directory containing
`web.js`, `cli.js` and `web-client/.next`. To avoid checking out Connect on each host,
run `npm ci --include=dev` and `npm pack` in a clean trusted checkout and install the resulting local tarball with
`npm install -g /path/to/archive.tgz`. Then use `term2-connect` instead of `node src/cli.ts`.
This is local packaging, not a published npm release.

Start `term2 --web --port 8787` and `node src/cli.ts serve 8788` in separate terminals.
Add a project in the **local owner UI** on port 8787. In another terminal run:

```sh
node src/cli.ts status
node src/cli.ts enable dev http://127.0.0.1:8787
```

The status should report `online: true`. Refresh **My machines**, choose **Open** and
enter the five-minute **pairing** code from `enable`. To add another trusted device,
sign it in with a new owner code and run `node src/cli.ts pair dev` on the development
machine. The host has the final say on device access. Use `devices` then `revoke dev ID`
to remove a device. A paired device has sensitive coding-agent capabilities.

## 3. Persistence, recovery and upgrades

* `docker compose stop` and `docker compose up -d` preserve the named `registry` volume.
  Do not use `down --volumes` unless you intend to discard all registrations. Back up the
  whole stopped volume, not just the main SQLite file. Protect backups as private credentials.
  Keep the volume on a local filesystem with SQLite locking, one replica only.
* A browser login lasts 12 hours. Sign out to end that session. For a lost browser, revoke
  its device grant at the host as well. To invalidate **all** owner sessions and unspent
  login codes, stop the coordinator and use the following commands. This leaves registered
  machines and local Term2 work intact. Use this procedure after restoring a volume.

  ```sh
  docker compose stop connect
  docker compose run --rm --no-deps connect node src/self-host.ts reset-sessions
  docker compose up -d --wait
  ```

* For a lost host token, remove the machine on the account page, register a new one, stop
  the host connector, move its old `~/.term2-connect/uplink.json` aside securely and repeat
  `link`. A restored backup can contain stale grants; reconcile them before restoring access.
* For upgrades, back up first and rebuild with `docker compose up --build -d --wait`.
  `GET /healthz` reports coordinator storage readiness, not agent/provider availability.
  Check host `doctor` for the BFF state. The connector, UI and agent are separate processes;
  reloading the page restores session state. Don't blindly resubmit an interrupted command.

# Term2 Connect — Remote Control preview

**Run your own coordinator or use a managed one.** Both use the same browser client,
direct-first transport, host authorization and Term2 runtime. You provide the development
machine and its AI provider. There is no subscription check, external login or
Term2-operated control plane required to self-host. No paid service is live yet.

### Personal server (matching Term2 preview required)

**Using the hosted service?** Start with the [phone setup guide](https://qduc.github.io/term2/remote/connect/). Run `term2 --remote` for coding or `term2 assistant --remote` for your personal desk (`term2 --server` for coding on older releases), opt in and confirm the matching code in your own GitHub account. Scan the account QR code on your phone or [open Term2 Connect](https://connect.term2.dev/account), sign in with the same account and choose **Open**. Keep the computer awake and the server running. The hosted service uses Cloudflare STUN by default to discover public addresses. Cloudflare sees the source IP and port during discovery. The browser tries direct WebRTC first. This checkout also supports optional encrypted fallbacks for compatible personal servers. Availability depends on the deployed coordinator. Use **Test connection** on the account page to see which path works.

**Using your own coordinator?** See [optional account fallbacks](SELF-HOST.md#optional-account-fallbacks) to enable a separately operated TURN service or bounded WebSocket forwarding. Both default to off. Set `TERM2_CONNECT_DIRECT_ONLY=1` on a personal server to require a direct connection.

With this coordinator and a Term2 build that lists `--login-connect` in its help,
configure a provider and workspace locally, then on the computer to control:

```sh
term2 --remote --origin https://connect.example.org --name workstation
```

Substitute your trusted origin. Choose remote access when asked. Sign in in the
browser that opens, or visit `/account` and enter the CLI's code under **Connect
a computer**. Check the name and code before confirming. For unattended startup,
enroll first with `term2 --login-connect` using the same flags, then start
`term2 --remote`. **Open** connects a signed-in browser without
another code. This explicitly trusts the coordinator to admit that account;
keep using manual pairing below if you want separately approved devices.
`term2 --logout-connect` forgets the local credential and disconnects attachments;
**Remove** revokes the machine at the coordinator. No public host port is needed.

For cross-repo verification build the sibling Term2 with `pnpm build && pnpm prepack`,
then run `npm run test:personal` here. CI and the self-host image pin Term2 2.16.0.
The remote Assistant uses the host's compact transcript: it shows the settled answer for each turn. To follow intermediate Assistant messages, use the terminal or `term2 assistant --web` on the host.

See [managed releases](deploy/managed.md) for the tag-based production rollout.

### Quick start: self-host without GitHub or PostgreSQL

From this checkout with Docker Compose v2 and BuildKit:

```sh
docker compose up --build -d --wait
docker compose exec connect node src/self-host.ts owner-code
```

Open **http://127.0.0.1:8790/account** on that computer. Enter the single-use code,
register a host, then follow [the host setup and recovery guide](SELF-HOST.md).
This builds a pinned UI from source, runs one unprivileged container and keeps SQLite
in one private volume. The first build downloads packages and Term2 sources. No public
image, domain, OAuth application, payment or managed database is required. The default
port is **loopback only**; never forward plain HTTP onto a public network.

Run the packaged Term2 web client over an authenticated connection, with a separate
connector process per device. The existing Term2 daemon owns sessions, approvals,
provider access and work. The coordinator, connectors and machines in this preview
belong to **one trusted local OS user** in local mode. The separate **account mode**
adds GitHub sign-in, PostgreSQL and owner-scoped signaling. Configure numeric GitHub
IDs or explicitly opt into self-service as described in DEPLOYMENT.md. Do not expose the local owner API.

## Which mode?

| Entry point | Use |
| --- | --- |
| `npm run self-host` | Single-owner SQLite coordinator. See [self-hosting](SELF-HOST.md). |
| `node src/cli.ts serve` | Local host, private registry and optional outbound connector |
| `npm run cloud` | Account-backed coordinator, no Term2 runtime or machine keys. See [operator guide](DEPLOYMENT.md). |
| `npm run edge` | Single-uplink loopback experiment, not the account service |
| `npm start` | Echo probe only, no agent access |

`npm run test:self-host` exercises the SQLite journey with the sibling build and an
isolated provider. `npm run test:install` repeats it using a private CLI archive installed
in a temporary prefix, with `term2` discovered via PATH. For the GitHub account tests
install PostgreSQL 16 server/client utilities (`initdb`, `pg_ctl`,
`pg_dump`, `pg_restore`, `psql`) and run as a non-root user. `npm run test:accounts` uses
a temporary Unix-socket-only cluster and a local GitHub double. `npm run test:accounts:term2`
extends that flow through the sibling's packaged web client and isolated daemon. For the
separate HTTPS, WSS and STUN smoke test run `npm run test:ingress` with Linux unprivileged
namespaces, Caddy, coturn and OpenSSL. `npm run verify` is the standalone CI gate.

## Two-process coordination lab

`src/edge.ts` is a separate, **loopback-only** coordinator. It serves a pre-rendered UI
and admits one outbound host installation, which can own multiple local registrations.
The host still owns device grants, machine signing keys, native peer processes and the
owner API. The edge does not need a Term2 checkout, private registry, native WebRTC or
agent credentials at runtime. See [the split topology](LOCAL-CONTROL.md#separate-edge).

```sh
# Once on the trusted build machine, with Term2 already built:
npm run export:ui
node -e "const fs=require('node:fs');fs.writeFileSync('link.key',require('node:crypto').randomBytes(32).toString('base64url'),{mode:0o600,flag:'wx'})"
# Terminal A, using the exported ui.json and the same private link.key:
npm run edge
# Terminal B, alongside the existing owner term2 --web:
CONNECT_EDGE=http://127.0.0.1:8790 node src/cli.ts serve 8788
```

Then use `enable` or `pair` below. Use the returned port **8790** for the browser.
`status` reports the outbound link. Keep `link.key` private; never put it in the UI or a
repository. Both files are deliberately created exclusively, not overwritten. Use
`CONNECT_UI` on the edge and `CONNECT_TOKEN_FILE` on both processes for alternative
paths. To run the edge from a minimal directory, copy `package.json`, `public/`,
`src/{edge,rendezvous,shell}.ts`, the shared browser modules listed by
`browserServer` in `src/shell.ts` and the exported UI,
install the pinned `ws` dependency and provision the link secret separately. This is
not a public deployment recipe.

## Try it locally

Use Node 24 on Linux with the `term2` and `term2-connect` checkouts side by side.
Build `term2` first (`pnpm install`, `pnpm build`, then `node scripts/build-web.mjs`)
or use an existing matching build. Install this repo with `npm ci --include=dev`.
Run each command from `term2-connect`. No package publication or global install required.

```sh
# Terminal 1: or reuse an already running, trusted loopback term2 --web
node ../term2/dist/web.js --port 8787

# Terminal 2: independent control service, NOT the echo probe
node src/cli.ts serve 8788

# Terminal 3: register the machine and mint the first one-use key
node src/cli.ts enable dev http://127.0.0.1:8787
```

Add a folder in the **owner** interface on port 8787 first. Only register trusted
Term2 endpoints. Open `http://127.0.0.1:8788/connect` and paste the `code` from
`enable`. A key expires after five minutes, on use, on replacement or at service stop.
Return to `/connect` to switch machines or choose **Check activity**. It requests the
20 most recent sessions from that machine and sorts pending decisions first. The picker
doesn't keep a cloud copy. **Forget** drops the browser key, not the host grant.

```sh
node src/cli.ts status
node src/cli.ts doctor
node src/cli.ts devices
node src/cli.ts pair dev                 # another browser key
node src/cli.ts revoke dev DEVICE_ID     # disconnect one browser or terminal
node src/cli.ts disable dev              # remove this registration and all its grants
node src/cli.ts stop                     # leave Term2 running
```

The browser stores non-exportable signing keys in IndexedDB. Keep the preview port and
host spelling stable; a changed origin has separate browser storage. The preview uses a
single browser origin for all of this owner's hosts, so browser preferences and drafts
are **not** a tenant-isolation boundary. After a disconnection, reopen the chat or reload
to recover authoritative state. Check the result before resending an interrupted command.

### Terminal device

Pair separately before disabling the machine. The terminal gets no generic daemon RPC
access. It uses the same authenticated WebRTC client as Chromium, not an SSH tunnel or a
second engine. This is a **command-line client**, not a full Ink TUI attachment.

```sh
node src/cli.ts pair dev | node src/cli.ts login
node src/cli.ts machines
node src/cli.ts workspaces dev
node src/cli.ts sessions dev
node src/cli.ts create dev WORKSPACE_ID
printf '%s' 'Summarize the project' | node src/cli.ts send dev SESSION_ID
node src/cli.ts watch dev SESSION_ID
node src/cli.ts abort dev SESSION_ID TURN_ID
node src/cli.ts forget dev
```

Use `workspaces[].workspaceId`, `session.id` from create, and `turnId` from send.
`watch` emits escaped SSE lines for up to an hour. Interrupting `watch` does not abort
the agent. Only send real prompts if you intend to use the host's configured provider.
The automated tests below use a local model double instead.

### Service management

`node src/cli.ts install-units DIRECTORY` stages three non-overwriting Linux user units.
Omit `DIRECTORY` to write to `~/.config/systemd/user`. Review paths, port availability,
user environment, provider setup and the current daemon's ownership before activating
anything. `systemd-analyze --user verify DIRECTORY/*.service` checks the generated units.
They use absolute Node and checkout paths; regenerate if those move. The CLI does **not**
start, replace or enable services. On a dedicated host with no existing daemon, the owner
can use `systemctl --user daemon-reload` and `systemctl --user enable --now term2-connect.service`.
User manager persistence after logout depends on the OS configuration. No reboot or login
persistence is implied by unit-file verification.

`TERM2_DIST` selects a trusted installed `dist/`. `TERM2_CONNECT_DIR` (default
`~/.term2-connect`) holds the private host registry and administrative Unix socket.
`TERM2_CLIENT_DIR` (default `~/.term2-devices`) holds terminal private keys. Keep these
directories outside repositories and protected. There is no password encryption at rest.

### Verification

Install Chromium using `npx playwright install chromium` if not already installed. Run
`npm run verify:local` for the following checks, with no external endpoints required:

| Command | Boundary |
| --- | --- |
| `npm run check` | TypeScript project and opted-in JS checks |
| `npm test` | Browser echo, pairing failures and bounded transfer under a stalled receiver |
| `npm run test:nat` | 10 MiB echo across the isolated IPv4 router below |
| `npm run test:control` | Two local host fixtures, key mismatch, path denial, stream cancellation and revocation |
| `npm run test:term2` | Real desktop Chromium, packaged UI and daemon, persistent grants, approval across restart, CLI watch/abort and detached work |
| `npm run test:term2:nat` | Three isolated network stacks: 390×844 touch Chromium behind NAT, independent edge, and outbound host. Direct owner HTTP access fails; edge restart and approval recovery must succeed. |

The last two suites use the sibling Term2 checkout's test helpers and isolated home.
The NAT tests require Linux namespace support and tools listed below. Startup and shutdown
are bounded. During the deliberate coordinator outage a browser socket refusal or a
test-pipe reset is expected; recovery requires a fresh connection and a completed turn.

See [the trust and transport contract](LOCAL-CONTROL.md) for limitations and the work
required before separating the cloud coordinator from the host.

## Remote agent benchmark

With a sibling Term2 build supporting `agent-view-v1`, build its CLI and UI
with `pnpm build && node scripts/build-web.mjs`. These tests use a disposable
home, a loopback model double and Chromium. The quick test refuses the direct
signaling socket. The Linux two-router variant blocks peer and TURN traffic
in the lab so real negotiation selects the encrypted WebSocket path.
No hosted account or public network is needed.

| Command | Browser behavior |
| --- | --- |
| `npm run test:agent` | Release provider steps immediately, leave twice, return for the decision and result |
| `TERM2_TEST_AGENT_MINUTES=30 npm run test:agent` | Pace the same work across 30 minutes |
| `TERM2_TEST_AGENT_WATCH=1 TERM2_TEST_AGENT_MINUTES=30 npm run test:agent` | Watch continuously for 30 minutes, including idle periods |
| `npm run test:agent:nat` | Run the same journey behind two NATs with outbound HTTPS only. Requires the offline lab below |
| `TERM2_TEST_SOAK=1 npm run test:agent:nat` | Measure five minutes of workstation presence with all pages closed before starting the journey |
| `TERM2_TEST_AGENT_MINUTES=30 npm run test:agent:nat` | Pace the two-router journey over 30 minutes and include liveness while the phone is away |

The fixture reads 200 files with 100 real shell calls. It verifies 50,000,000
bytes of local output and one approved operation. Markers in decoded browser
responses catch disclosures. The 256 KiB test budget counts encrypted binary
frames in both directions, excluding account traffic, signaling, static UI,
WebSocket/TLS headers and the coordinator's routing ID. The meter adds a
test hook to the received browser transport script to count decoded bytes
without copying the transcript. The lab also reports time from opening the
machine to the composer and IP byte counters including UI delivery, setup
and both ends of the relay. Those totals overlap the application count.

After the measurement, a separate inspection checks paging, keyboard access
and explicit retrieval. The terminal resumes the conversation and sends a
follow-up visible on the phone. The phone stops a terminal retry before the
first token. A delayed send receipt checks that the next draft stays editable
until the send button is ready again. Lost submissions exercise explicit
retry with the same request ID, admission while away, switching chats and
returning a message to a draft.

## Offline two-router lab

Use a sibling Term2 build with account fallback support and a current browser UI.
Run `npm run test:relay` to exercise encrypted fallback with direct signaling refused.
The lab runs the packaged host with a scripted provider and an unmodified
Chromium browser behind two independent Linux NAT routers. A fifth namespace
holds the coordinator, a throwaway TLS certificate, and a local Pion STUN/TURN
server. The lab WAN has no physical interface or default route. Changes to
forwarding, filtering and delay exist only inside these namespaces.

Linux needs unprivileged user and network namespaces, Bash, util-linux, iproute2
including `tc` with netem, iptables with conntrack, OpenSSL, Go 1.23+ and the
Playwright Chromium installation. After the normal sibling and Node setup,
`npm run setup:network` prepares and verifies the Go modules under `node_modules`.
It may download dependencies on a fresh machine. A populated local Go cache also
works. The test itself disables Go downloads.

| Command | Evidence |
| --- | --- |
| `npm run test:network` | Direct across two NATs, destination-dependent ports forcing TURN/UDP, TCP-only TURN, HTTPS/WSS only, interruption during a write, conversation recovery and switching back to direct. |
| `TERM2_TEST_SOAK=1 npm run test:network` | Measure idle bytes and wait for a scheduled direct retry without an online event. |
| `TERM2_TEST_SOAK=turn npm run test:network` | Also keep TURN active past the ten-minute credential lifetime and send another turn. |
| `TERM2_TEST_TURN_OPEN=host npm run test:network` | Keep both TURN listeners reachable from the host while the browser loses UDP and then all TURN access. Use `browser` to reverse the restriction. |
| `TERM2_TEST_HOP_MS=30 npm run test:network` | Add 30 ms at each hop for a 120 ms peer round trip. Accepts 1–99 ms per hop. Test and protocol deadlines stay fixed. |
| `npm run test:relay` | Separate browser test of diagnostics, discovery failure, coordinator restart, reload, and revocation with direct signaling refused. |

The default routers add 28 ms to the peer round trip. The lab closes the separate
enrollment tab before measuring chat so its five-second presence polls stay out
of the packet counts. The test logs byte counts and timings,
never prompts or negotiated descriptions. `Traffic` counts browser-side binary
WebSocket payloads in both directions. The packet counters also include headers,
TLS, static assets, signaling and network retries. Treat these as separate
measurements. These scenarios do not reproduce a particular enterprise proxy,
carrier or cloud browser policy.

## Original direct path experiment

Can a browser behind NAT reach a Node WebRTC peer on a routable machine without sending
application data through our server? This first slice tests that path with a single random
echo, **not remote access to a shell or agent**. It is a lab tool, not a public identity service.

### Reproduce

Node 24, npm, Linux with a supported native `@roamhq/wrtc` build, and Chromium:

```sh
npm ci --include=dev
npx playwright install chromium
npm run check
npm test
npm run test:nat
```

`npm test` exercises rejected credentials, expiry, duplicate joins, a real Chromium page
and a separate Node peer, and rejects reuse after negotiation. The browser sees only
`join`, `offer` and `answer` on its signaling WebSocket. It checks the returned nonce,
selected ICE pair and DTLS state rather than treating a successful offer as connectivity.

`test:nat` additionally requires Linux unprivileged user, network, PID and mount namespaces,
Bash, iproute2, util-linux, iptables NAT, sysctl, socat and timeout. It creates a disposable
router and two endpoints with **no external connectivity**. Chromium sits behind IPv4 source
NAT. The host has no route to the browser's subnet. A test-only TCP pipe carries the signaling
WebSocket between namespaces. WebRTC has to cross the router separately. The test also
requires a nonzero UDP NAT counter. All namespace processes die with the lab's PID 1.
If namespace creation is disallowed, use a compatible Linux environment; do not run the
router commands outside the namespace wrapper.

This models a browser behind a router and a reachable VPS. It does not test a real carrier,
VPS firewall, dual NAT, STUN infrastructure, Safari, network handoff or long-lived sessions.
External validation is deferred. Neither suite needs public infrastructure.

## Shared byte transport

`src/channel.js` runs unchanged in Node and Chromium. `byteChannel(channel, receive)` owns
one reliable ordered `term2-bytes-v1` DataChannel. Call `send(bytes)` after open, keep the
input unchanged until it settles, and await it before sending again. Directions are independent.
An ACK confirms byte receipt, not command execution. `receive` gets one reassembled message
synchronously; consumers must separately bound any application work they enqueue.

One message per direction, 1 byte to 16 MiB. Frames carry a 12-byte ID/offset/total header
and up to 16 KiB of payload. The sender has at most eight unacknowledged chunks (128 KiB
payload), not counting the source message. Each ACK is an 8-byte ID/next-offset pair.
Transfers time out after 15 seconds without progress. Invalid framing, peer loss or `close()`
ends the channel and rejects pending sends. There is no automatic command retry.

The default page echoes a UUID. `/#large` adds Unicode test data for a 10,485,797-byte
round trip, compared byte for byte in both browser suites. A separate native peer deliberately
withholds ACKs to check the in-flight limit and disconnect handling.

### Manual echo

1. `npm start` listens on `127.0.0.1:8787` for five minutes. `PORT` overrides the port.
   It exclusively creates `.pairing.json` (mode 0600). Don't publish this file or log its contents.
2. In a second terminal in this directory run `npm run peer` and, within 90 seconds, open
   the printed HTTP address and enter only `browserKey` from the file.
3. Expect `Direct echo verified` with transport and candidate types. Stop the server with
   Ctrl+C. A new pairing requires a fresh server. If interrupted uncleanly, confirm the old
   process is gone before discarding its stale pairing file.

For a separately hosted, controlled experiment the signaler needs trusted HTTPS ingress
with WebSocket upgrade support. The peer accepts `CONNECT_URL` (HTTPS origin) and `HOST_KEY`
instead of a local file. Supply keys privately, never as URL parameters. `STUN_URL` is
optional (`stun:hostname:port`); set it on both the server and peer to test an authorized
STUN endpoint. Neither automated test needs an external service. There is no TURN fallback.

### Echo-only boundary and wire

`src/signaling.ts` serves the probe and `/signal`. One process admits one pair with distinct
256-bit bearer keys. In either order, host sends `{type:'offer',key,sdp}` and browser sends
`{type:'join',key}`. Both endpoints gather ICE into SDP (no trickle). The server forwards
the offer without the key, includes optional STUN configuration, then forwards the browser's
`{type:'answer',sdp}` to the host and closes signaling. Disconnect before completion burns
the pairing. WebSocket payload limit: 64 KiB. Close codes: 4001 expired, 4002 partner gone,
4003 rejected. No database, session history or data relay.

The signaler sees SDP including candidate addresses and fingerprints and is trusted for
this experiment. A key gates signaling, not machine ownership. DTLS does not independently
authenticate a Term2 account. **Do not attach this public probe to a daemon socket.**
Production requires device enrollment, endpoint identity binding, host-side authorization,
revocation and a separately supervised connector. The echo peer intentionally has none of
the daemon's capabilities.

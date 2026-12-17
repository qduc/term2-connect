# Local control: interface and trust contract

This is the local single-owner topology, not a deployable cloud control plane.

```text
owner CLI -> private Unix control socket -> loopback coordinator
                                               | IPC per authenticated device
browser or terminal <--- signed WebRTC ------> connector child -> loopback Term2 web BFF
                                                                          -> gateway -> daemon
```

## Owners and lifecycle

* `src/cli.ts` is the administrative interface. It checks the running owner BFF before
  registering a fixed `http://127.0.0.1:PORT` origin. Use a stable port under the owner's
  control. `doctor` probes workspace discovery; it does not verify provider credentials.
* `src/access.ts` is a single-writer, local file registry, not a database for competing
  coordinators. Host identities, device public keys and origins survive a restart. The
  containing directory must be owned by the current UID and inaccessible to other users.
  Writes replace a private file by rename. Enrollment keys live only in memory.
* `src/local.ts` serves the prepared UI and `/connect/signal` only on IPv4 loopback. It
  checks Host and WebSocket Origin. It does not accept HTTP operations under `/api`.
  Status exposes identifiers and active attachments, not key material or conversation data.
* `src/ui.ts` renders a fresh trusted local Next build once without passing gateway
  credentials and closes that renderer. Static assets come from the installed build,
  **not** from a registered machine. The preview inserts `public/bootstrap.js` before
  hydration to route same-origin API fetches into `public/browser.js`. This depends on
  the current Next HTML and asset conventions. It is a preview adapter, not a general
  Next reverse proxy. A released web client should have an explicit transport entry point.
* `src/connector.ts` is the only server process loading native WebRTC. It verifies a grant
  before offering and again before applying an answer. Closing the control socket, channel,
  or coordinator releases the attachment. The web launcher, gateway and daemon are separate.
  No claims about surviving OS shutdown or resuming an arbitrary killed shell process.

## Enrollment and signaling

The trusted user hands a fresh 192-bit one-use key to a browser or terminal. It signs
the enrollment transcript with a newly generated P-256 key. The coordinator checks that
proof and consumes the key on successful registration. The device pins the returned
host public key. This first exchange **trusts the local service and its browser code**.

`src/session.js` is shared between Chromium and the terminal. Signatures cover UTF-8
JSON arrays prefixed with `term2-local-v1`. A fresh challenge binds a join to machine and
device IDs. The host signs the offer including that challenge, and the client signs both
offer and answer, binding the negotiated DTLS fingerprints. This is not an independent
security audit or a zero-knowledge claim. SDP still discloses connection metadata.
The WebSocket remains open for liveness and revocation, not session data. The local
server caps connections at 16 and pings every 15 seconds. A missed pong by the next
interval ends the attachment. The agent need not stop when this happens.

Revoking persists removal first, invalidates pending enrollment for the machine and waits
for matching child exits before acknowledging success. A four-second exit timeout reports
failure. Revocation does not undo commands already accepted by the daemon. `disable`
removes the machine entirely. Dropping local device storage alone does not revoke access.

## Data path and limits

`src/routes.ts` is the host-side allowlist, before `src/bridge.ts` contacts the fixed BFF.
The BFF retains its own request validation, signed gateway assertions and execution policy.
The client can read workspace/session lists, session event streams, settings projections,
skills and models, create chats in existing workspaces, submit messages, interrupt a turn,
answer interactions, and discover/configure model selection and reasoning effort. These
are trusted owner capabilities, **not** a sandbox for untrusted collaborators. Tool use
and approval decisions can have real host side effects.

Unlisted operations return 403, including changing approval mode, credentials, global
settings, workspace grants, running generic session commands or browsing new roots.
Some controls in the reused local UI remain visible but unavailable. Binary downloads,
image references, file previews, and full settings management are not provided by this
adapter. No forwarding of browser auth headers, cookies, arbitrary destinations or redirects.

`src/link.js` serializes JSON envelopes over `term2-bytes-v1`. Client request IDs are
strictly increasing per connection. `request` carries an operation, `head` precedes
UTF-8 `chunk` frames, and `end` or `error` terminates the response. `pull` acknowledges
consumer capacity per stream. `cancel` aborts the corresponding upstream fetch, not
an admitted agent turn. The byte transport's ACKs are not application confirmation.

* 30 concurrent client requests, 32 host transfers, at most 64 queued messages / 8 MiB
  in the application sender. POST bodies are limited to 1,048,576 JS string code units.
* 64 KiB upstream slices; one outstanding chunk per response. A stalled consumer times
  out after 30 seconds. The host bounds non-streaming operations and header wait at 30 s;
  the client adds a 40 s deadline. SSE subscriptions can remain idle after headers.
* No automatic resubmission of mutations. Use the session's authoritative history after
  lost acknowledgments. The existing UI handles direct-wire snapshots and replay.

## Separate edge

In split mode the owner runs the same local control service with `CONNECT_EDGE` set.
`src/uplink.ts` opens one outbound WebSocket to the separate `src/rendezvous.ts` server
using a dedicated, pre-provisioned random 32-byte bearer credential. That credential
is **not** a machine signing key. It authenticates one trusted host installation, not
user accounts. The edge tracks presence and at most 16 signaling attachments in memory.
It serves only the exported UI and fixed client assets, never `/api` or a caller-chosen
proxy target. The host opens a fixed loopback signaling socket per browser. Browser and
host exchange the same enrollment and signed negotiation frames as in local mode.

The edge remains trusted for UI delivery and sees short-lived enrollment keys, public
identities, ICE metadata and SDP. Heartbeats detect a dead link. Reconnection backs off
from 250 ms to 10 s. A signaling outage closes affected attachments, not daemon work;
reopen the page after reconnection. There is no offline grant lease or automatic mutation
retry. This mode does not claim that a connection survives loss of the coordinator.

`tests/nat.sh` uses disposable Linux network namespaces. In the full product flow,
both the browser and host reach the router's edge listener through separate test-only
TCP adapters. UDP crosses the NAT router independently. The lab shares the filesystem
and UID; it proves network separation, not OS privilege separation. A hostile coordinator,
public TLS, multi-owner routing, independent key recovery and real carrier networks remain
outside this test. Don't port-forward these listeners.

## Self-hosted and managed authorities

`src/platform.ts` owns the common session, WebSocket, machine and disconnect policy.
The two explicit entry points choose an authority; missing GitHub configuration never
silently falls back to local login. `src/authority.ts` defines the contract and its
GitHub/PostgreSQL implementation. `src/self-host.ts` selects `src/owner.ts` with a
single SQLite owner. Manual hosts require a separate host-side pairing. Personal
servers explicitly opt into account-authorized attachments instead.

### Personal account access

The host starts `POST /register/start?name=…` without a browser Origin. A private
poll identifier and a separate eight-character confirmation code expire in five
minutes. The signed-in owner previews and approves the computer using same-origin
`POST /register/preview` and `/register/approve` with the code in the body. The
first approved `/register/poll` consumes the pending entry and creates the
machine; only the CLI receives its credential. Pending entries are bounded and
lost on restart. The CLI stores the registration in `connect/machine.json` under
the Term2 config directory, never the browser session.

The authenticated `/host` uplink advertises `x-term2-account-access: 1`. Only
that active host gets `accountAccess` in `/me` and the configured STUN endpoint
in its ready frame. The normal owner/session check still precedes signaling.
The host creates a private, disposable registry for each connection and includes
an enrollment code in its challenge. This is **not** an independent trust factor:
the host trusts the coordinator's account admission. The browser enrolls an
ephemeral key and signs join and answer on the same socket. Closing it destroys
the grant and peer, not the agent. A reconnect starts with fresh authorization.
Manual hosts never send that challenge field or accept this combined sequence.

For online account hosts, **Test connection** on the account page starts
one disposable attachment using the same signed exchange as **Open**.
The test closes the channel without sending any application requests.
The browser displays timings, candidate types and protocols from the signed
offer and answer, connection states, numeric error codes and sampled ICE
check counts. The report stays in memory until the dialog closes. Only
**Copy report** writes it to the clipboard. Never include raw descriptions,
addresses, keys, identifiers or free-form exception messages in the report.

**Answer sent** records a browser send, with no acknowledgement from the host.
A `srflx` candidate on each side shows that both discovered mapped addresses.
Repeated ICE checks without replies suggest a blocked path but cannot identify
a specific firewall or prove that the host received the answer.

Both peers send their current description after ICE gathering completes or three
seconds, whichever comes first. With STUN enabled, some interfaces returned
usable candidates immediately while another held the completion event past the
browser's connection deadline. In this non-trickle protocol, waiting indefinitely
can prevent the other peer from ever seeing an offer. A reachable STUN service
does not guarantee a direct connection across all networks.

New Term2 builds advertise `request-v1` in their HTML. The exported shell marks
remote mode and injects the request adapter before hydration. Only legacy builds
without the marker need the fetch interception fallback. The host still enforces
the limited BFF route set, including for account-authorized connections.

The SQLite authority uses the Node 24 built-in driver, WAL, transactional schema versioning
and a separate exclusive SQLite lock for one coordinator per data directory. A CLI-only
command mints a random 256-bit owner code, replacing any unspent code. Its hash is consumed
by an atomic conditional delete within five minutes. `POST /auth/owner` requires the exact
origin and action header; the code travels in the body. Successful login issues a 12-hour
HttpOnly SameSite=Strict cookie (Secure on HTTPS). Host tokens and session IDs are stored
only as hashes. The SQLite owner is not a developer team or multi-tenant account. Possession
of the private volume or access to execute commands in the container implies administrative
authority. Use a dedicated origin. On plain loopback HTTP, cookies are shared across ports
on the same hostname; only use this mode on a trusted machine.

`term2-connect link` persists an owner-provided outbound coordinator origin and bearer token
in a private host-side `uplink.json`. `CONNECT_EDGE` and `CONNECT_TOKEN_FILE` take precedence
when provided together. This credential is not a device approval or a machine signing key.

## GitHub account coordinator (separate mode)

`src/cloud.ts` runs `src/platform.ts`, **not** the single-link experiment. The account
process has no `Registry`, daemon socket, native peer or Term2 installation. It serves the
trusted UI bundle and handles GitHub sign-in, account-owned machine slots and WebSocket
admission. The only entry point accepting an OAuth double is the testable library, and
only with explicit IPv4 loopback origins. The production entry point always uses GitHub.

`src/github.ts` stores one-use five-minute OAuth state digests and the PKCE verifier in
PostgreSQL. A successful callback verifies the user by immutable numeric GitHub ID, checks
the configured admission policy and discards the GitHub API token after profile lookup.
The same policy (numeric ID list or explicit `all-github-users`) gates existing sessions
and host credentials at connection time. Self-service never changes machine ownership
checks. Desktop activation keeps only the short confirmation code in tab storage across
sign-in, clears the fragment, and previews the computer without approving it. Login cookies
are HttpOnly, Secure, SameSite=Lax and host-only for 12 hours. Stored session and host
tokens are SHA-256 digests of high-entropy random values. Sessions do not contain machine
private keys. Only the host can accept local device pairings and resolve agent requests.

`GET /me` returns this account's registered slots and live presence. `POST /machines?name=…`
issues a slot and returns a link token once. `POST /remove?id=…` invalidates the token and
closes its route. `POST /logout` removes this login and disconnects its clients. Mutations
require same-origin requests with `X-Term2-Action: 1`. `GET /healthz` checks the database
connection holding the single-coordinator lease. Administer host device grants separately
through the Unix CLI. Logout or slot removal does not erase a host's registered device keys.

The host dials `/host` over WSS with its bearer token. The browser's `/connect/signal?machine=…`
requires a live login, exact origin and an owner-matching UUID. Each slot is one host
**installation**; a host can register several local workspaces/machines. Do not share a host
between untrusted users. `src/rendezvous.ts` supplies independent in-memory signaling slots.
Only one coordinator is supported per database. A dedicated PostgreSQL advisory lock enforces
this; abandoning the lease closes the process's sockets. Revocation is local to that process;
direct SQL changes are not a live revocation interface. A restart drops connections, not agent work.

The coordinator remains trusted for delivery of browser code and initial enrollment. A
compromised browser origin, shared browser profile or malicious coordinator is outside the
isolation guarantee. No external identity or traffic test has been performed. See
[deployment and recovery](DEPLOYMENT.md).

## Deferred local boundary

Keep the listeners private. The local coordinator shares the host OS identity, registry
and process tree; it is **not** an Internet service. Never publish the local preview or
its owner web endpoint. A running loopback port alone is not proof of host identity. No external
OAuth, push delivery to closed browsers, relay fallback, public NAT success, native mobile
or full remote Ink TUI support has been established here.

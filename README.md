# Term2 Connect — direct path experiment

Can a browser behind NAT reach a Node WebRTC peer on a routable machine without sending
application data through our server? This first slice tests that path with a single random
echo, **not remote access to a shell or agent**. It is a lab tool, not a public identity service.

## Reproduce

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

## Manual echo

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

## Boundary and wire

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

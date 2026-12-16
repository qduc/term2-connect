import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { WebSocketServer, WebSocket } from 'ws';

// One ephemeral rendezvous per process. No general forwarding or session persistence.
export async function listen(port = 0, ttlMs = 300_000, stun = '') {
  if (stun && !/^stun:[a-z0-9.-]+:\d{1,5}$/i.test(stun)) throw Error('Expected stun:hostname:port');
  const hostKey = randomBytes(32).toString('base64url');
  const browserKey = randomBytes(32).toString('base64url');
  const page = readFileSync(new URL('../public/index.html', import.meta.url));
  const script = readFileSync(new URL('../public/probe.js', import.meta.url));
  const transport = readFileSync(new URL('./channel.js', import.meta.url));
  const http = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'"
    );
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (req.method === 'GET' && req.url === '/')
      res.writeHead(200, { 'Content-Type': 'text/html' }).end(page);
    else if (req.method === 'GET' && req.url === '/probe.js')
      res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(script);
    else if (req.method === 'GET' && req.url === '/channel.js')
      res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(transport);
    else res.writeHead(404).end();
  });
  const ws = new WebSocketServer({
    server: http,
    path: '/signal',
    maxPayload: 65536,
    perMessageDeflate: false,
  });
  let host: WebSocket | undefined, browser: WebSocket | undefined, offer: string | undefined;
  let finished = false;
  function finish(code: number) {
    if (finished) return;
    finished = true;
    offer = undefined;
    for (const peer of ws.clients) peer.close(code);
  }
  const expiresAt = Date.now() + ttlMs;
  const expiry = setTimeout(() => finish(4001), ttlMs);
  ws.on('connection', (socket) => {
    socket.on('error', () => socket.terminate());
    if (finished || ws.clients.size > 16) return socket.close(4003);
    const login = setTimeout(() => socket.terminate(), 5000);
    socket.on('close', () => {
      clearTimeout(login);
      if (socket === host || socket === browser) finish(4002);
    });
    socket.on('message', (bytes, binary) => {
      if (finished || Date.now() >= expiresAt || binary || socket.readyState !== WebSocket.OPEN)
        return socket.close(4003);
      let msg;
      try {
        msg = JSON.parse(bytes.toString());
      } catch {
        return socket.close(4003);
      }
      const sdp = msg?.sdp;
      const valid = typeof sdp === 'string' && sdp.startsWith('v=0\r\n') && sdp.length < 60000;
      if (socket === browser && offer && msg?.type === 'answer' && valid) {
        host!.send(JSON.stringify({ type: 'answer', sdp }));
        finish(1000);
        return;
      }
      if (socket === host || socket === browser) return socket.close(4003);
      if (!host && msg?.key === hostKey && msg.type === 'offer' && valid) {
        host = socket;
        offer = sdp;
      } else if (!browser && msg?.key === browserKey && msg.type === 'join') browser = socket;
      else return socket.close(4003);
      clearTimeout(login);
      if (browser && offer) browser.send(JSON.stringify({ type: 'offer', sdp: offer, stun }));
    });
  });
  http.listen(port, '127.0.0.1');
  await once(http, 'listening');
  const address = http.address();
  if (!address || typeof address === 'string') throw Error('No TCP port');
  return {
    hostKey,
    browserKey,
    expiresAt,
    url: `http://127.0.0.1:${address.port}`,
    async close() {
      clearTimeout(expiry);
      for (const peer of ws.clients) peer.terminate();
      ws.close();
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}

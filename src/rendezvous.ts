import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { WebSocket, WebSocketServer } from 'ws';
import { browserServer, type Shell } from './shell.ts';
import { randomUUID, timingSafeEqual } from 'node:crypto';

export function loadUI(bundle: string) {
  const ui: Shell = new Map();
  for (const [path, mime, data] of JSON.parse(readFileSync(bundle, 'utf8'))) {
    if (path !== '/' && !path.startsWith('/_next/static/')) throw Error('Unexpected UI path');
    ui.set(path, { mime, data: Buffer.from(data, 'base64') });
  }
  return ui;
}

// One trusted host installation per lab rendezvous.
export async function rendezvous(bundle: string, token: string, port: number) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw Error('Expected a 32-byte base64url link token');
  const ui = loadUI(bundle);
  let address = '';
  const server = browserServer(ui, () => address);
  const sockets = new WebSocketServer({
    server,
    maxPayload: 98304,
    perMessageDeflate: false,
    verifyClient: ({ req }: { req: import('node:http').IncomingMessage }) => {
      if (req.headers.host !== address) return false;
      if (req.url === '/connect/signal') return req.headers.origin === `http://${address}`;
      const auth = Buffer.from(req.headers.authorization ?? '');
      const expected = Buffer.from('Bearer ' + token);
      return (
        req.url === '/host' &&
        !req.headers.origin &&
        auth.length === expected.length &&
        timingSafeEqual(auth, expected)
      );
    },
  });
  const route = slot();
  const heartbeat = keepAlive(sockets);
  sockets.on('connection', (ws, req) => {
    route.attach(ws, req.url === '/host');
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  address = '127.0.0.1:' + (server.address() as { port: number }).port;
  return {
    url: `http://${address}`,
    close: async () => {
      clearInterval(heartbeat);
      for (const ws of sockets.clients) ws.terminate();
      sockets.close();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

export function slot(stun?: string) {
  let host: WebSocket | undefined;
  const clients = new Map<string, WebSocket>();
  return {
    online: () => host?.readyState === WebSocket.OPEN,
    close() {
      host?.terminate();
      for (const c of clients.values()) c.terminate();
    },
    attach(ws: WebSocket, isHost: boolean, accountAccess = false) {
      if (isHost) {
        if (host) return ws.close(4003);
        host = ws;
        ws.once('close', () => {
          host = undefined;
          for (const client of clients.values()) client.close(4002);
          clients.clear();
        });
        ws.on('message', (data, binary) => {
          try {
            if (binary) throw Error();
            const { id, frame, closed } = JSON.parse(data.toString());
            const client = clients.get(id);
            if (!client) return;
            if (closed) return client.close([1000, 4002, 4003, 4004].includes(closed) ? closed : 4002);
            if (!['challenge', 'offer', 'enrolled'].includes(frame.type)) throw Error();
            if (client.bufferedAmount > 131072) return client.terminate();
            client.send(JSON.stringify(frame));
          } catch {
            ws.terminate();
          }
        });
        ws.send(JSON.stringify({ ready: true, stun: accountAccess ? stun : undefined }));
        return;
      }
      if (!host || host.readyState !== WebSocket.OPEN || clients.size >= 16) return ws.close(4002);
      const link = host;
      const id = randomUUID();
      clients.set(id, ws);
      link.send(JSON.stringify({ id, open: true }));
      ws.once('close', () => {
        clients.delete(id);
        if (link.readyState === WebSocket.OPEN) link.send(JSON.stringify({ id, closed: true }));
      });
      // Account hosts issue a one-attachment grant on this same authenticated
      // socket. Legacy devices still enroll and join on separate connections.
      let expected = accountAccess ? ['enroll'] : ['join', 'enroll'];
      ws.on('message', (data, binary) => {
        try {
          const frame = JSON.parse(data.toString());
          if (
            binary ||
            !Buffer.isBuffer(data) ||
            data.length > 65536 ||
            link.bufferedAmount > 262144 ||
            !expected.includes(frame.type)
          )
            throw Error();
          expected =
            frame.type === 'join' ? ['answer'] : accountAccess && frame.type === 'enroll' ? ['join'] : [];
          link.send(JSON.stringify({ id, frame }));
        } catch {
          ws.close(4003);
        }
      });
    },
  };
}

export function keepAlive(sockets: WebSocketServer) {
  const stale = new WeakSet<WebSocket>();
  sockets.on('connection', (ws) => {
    ws.on('error', () => ws.terminate());
    ws.on('pong', () => stale.delete(ws));
  });
  return setInterval(() => {
    for (const ws of sockets.clients) {
      if (stale.has(ws)) ws.terminate();
      else {
        stale.add(ws);
        ws.ping();
      }
    }
  }, 10000);
}

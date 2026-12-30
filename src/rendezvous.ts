import type { Allowance, Path } from './fallback.ts';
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

// A reader can have eight records in flight in each direction. Pace short
// bursts past the byte allowance without blocking the multiplexed host. Keep
// this queue below the channel's 15-second ACK deadline and drop only this
// attachment if it cannot keep up.
function outbox(ws: WebSocket, budget: Allowance) {
  const pending: { target: WebSocket; payload: Buffer; size: number; until: number }[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let queued = 0;
  ws.once('close', () => {
    clearTimeout(timer);
    pending.length = 0;
  });
  function pump() {
    while (pending.length && ws.readyState === WebSocket.OPEN) {
      const { target, payload, size, until } = pending[0];
      if (target.readyState !== WebSocket.OPEN || target.bufferedAmount > 192 * 1024) return ws.close(4008);
      const wait = budget.wait(size);
      if (performance.now() + wait > until) return ws.close(4008);
      if (wait) {
        timer = setTimeout(pump, wait);
        return;
      }
      target.send(payload, { binary: true });
      queued -= size;
      pending.shift();
    }
  }
  return (target: WebSocket, record: Buffer, id?: string) => {
    const size = record.length + 36;
    if (pending.length >= 32 || queued + size > 272 * 1024) return ws.close(4008);
    const payload = id ? Buffer.concat([Buffer.from(id), record]) : Buffer.from(record);
    queued += size;
    pending.push({ target, payload, size, until: performance.now() + 11000 });
    if (pending.length === 1) pump();
  };
}

export function slot(stun?: string, allowance?: Allowance) {
  let host: WebSocket | undefined;
  type Attachment = {
    ws: WebSocket;
    path: Path;
    answered: boolean;
    confirmed: boolean;
    next?: string;
    send?: ReturnType<typeof outbox>;
  };
  const clients = new Map<string, Attachment>();

  // Only the host uplink multiplexes. The browser cannot choose another
  // attachment's UUID. Length includes the 16-byte HPKE tag and channel header.
  function relay(client: Attachment, target: WebSocket, record: Buffer, id?: string) {
    if (client.ws.readyState !== WebSocket.OPEN) return;
    if (
      client.path !== 'websocket' ||
      !client.answered ||
      (id && !client.confirmed) ||
      (client.confirmed ? record.length < 24 && !(id && record.length === 20) : record.length !== 16) ||
      record.length > 16412
    )
      return client.ws.close(4003);
    if (!client.send) return client.ws.close(4008);
    client.confirmed = true;
    client.send(target, record, id);
  }
  return {
    online: () => host?.readyState === WebSocket.OPEN,
    close() {
      host?.terminate();
      for (const c of clients.values()) c.ws.terminate();
    },
    attach(ws: WebSocket, isHost: boolean, accountAccess = false, path: Path = 'direct') {
      if (isHost) {
        if (host) return ws.close(4003);
        host = ws;
        ws.once('close', () => {
          host = undefined;
          for (const client of clients.values()) client.ws.close(4002);
          clients.clear();
        });
        ws.on('message', (data, binary) => {
          try {
            if (binary) {
              if (!Buffer.isBuffer(data) || data.length < 36) throw Error();
              const client = clients.get(data.toString('utf8', 0, 36));
              if (client) relay(client, client.ws, data.subarray(36));
              return;
            }
            const { id, frame, closed } = JSON.parse(data.toString());
            const attachment = clients.get(id);
            if (!attachment) return;
            const { ws: client, path } = attachment;
            if (closed) return client.close([1000, 4002, 4003, 4004, 4008].includes(closed) ? closed : 4002);
            if (!['challenge', 'offer', 'enrolled'].includes(frame.type)) throw Error();
            if (attachment.next) {
              if (attachment.next !== frame.type) return client.close(4003);
              attachment.next =
                frame.type === 'challenge' ? 'enroll' : frame.type === 'enrolled' ? 'join' : 'answer';
            }
            if (client.bufferedAmount > 131072) return client.terminate();
            if (client.readyState !== WebSocket.OPEN) return;
            const turn = path === 'turn' && frame.type === 'challenge' ? allowance?.issue?.() : undefined;
            client.send(JSON.stringify({ ...frame, turn }));
          } catch {
            ws.terminate();
          }
        });
        ws.send(JSON.stringify({ ready: true, stun: accountAccess ? stun : undefined }));
        return;
      }
      if (!host || host.readyState !== WebSocket.OPEN || clients.size >= 16) return ws.close(4002);
      if (host.bufferedAmount > 384 * 1024) return ws.close(4008);
      if (path !== 'direct' && (!accountAccess || !allowance?.start())) return ws.close(4008);
      const link = host;
      const id = randomUUID();
      const attachment: Attachment = {
        ws,
        path,
        answered: false,
        confirmed: false,
        next: accountAccess ? 'challenge' : undefined,
        send: path === 'websocket' && allowance ? outbox(ws, allowance) : undefined,
      };
      clients.set(id, attachment);
      link.send(
        JSON.stringify({
          id,
          open: true,
          path: path === 'direct' ? undefined : path,
          turn: path === 'turn' ? allowance?.issue?.() : undefined,
        })
      );
      ws.once('close', () => {
        clients.delete(id);
        if (link.readyState === WebSocket.OPEN) link.send(JSON.stringify({ id, closed: true }));
      });
      // Account hosts issue a one-attachment grant on this same authenticated
      // socket. Legacy devices still enroll and join on separate connections.
      let expected = accountAccess ? ['enroll'] : ['join', 'enroll'];
      ws.on('message', (data, binary) => {
        try {
          if (
            ws.readyState !== WebSocket.OPEN ||
            link.readyState !== WebSocket.OPEN ||
            !Buffer.isBuffer(data)
          )
            return ws.terminate();
          if (binary) return relay(attachment, link, data, id);
          const frame = JSON.parse(data.toString());
          if (link.bufferedAmount > 384 * 1024) return ws.close(4008);
          if (
            data.length > 65536 ||
            !expected.includes(frame.type) ||
            (attachment.next && frame.type !== attachment.next)
          )
            throw Error();
          if (attachment.next)
            attachment.next = frame.type === 'enroll' ? 'enrolled' : frame.type === 'join' ? 'offer' : 'done';
          expected =
            frame.type === 'join' ? ['answer'] : accountAccess && frame.type === 'enroll' ? ['join'] : [];
          if (frame.type === 'answer') attachment.answered = true;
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

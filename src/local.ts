import { browserServer } from './shell.ts';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { WebSocketServer, WebSocket } from 'ws';
import { Registry, token, valid } from './access.ts';
import { prepareUI } from './ui.ts';

async function terminate(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit', { signal: AbortSignal.timeout(4000) });
  child.kill('SIGKILL');
  await exited;
}

export async function local(directory: string, port: number) {
  const registry = new Registry(directory);
  const ui = await prepareUI();
  const peers = new Map<WebSocket, { name: string; id: string; child: ChildProcess; active: boolean }>();
  let address = '';
  const server = browserServer(ui, () => address);
  const sockets = new WebSocketServer({
    server,
    path: '/connect/signal',
    maxPayload: 65536,
    perMessageDeflate: false,
    verifyClient: ({ req, origin }: { req: import('node:http').IncomingMessage; origin: string }) =>
      req.headers.host === address && origin === `http://${address}`,
  });
  sockets.on('connection', (socket) => {
    socket.on('error', () => socket.terminate());
    if (sockets.clients.size > 16) return socket.close(4003);
    const nonce = token();
    socket.send(JSON.stringify({ type: 'challenge', nonce }));
    const timeout = setTimeout(() => socket.terminate(), 35000);
    socket.once('close', () => {
      clearTimeout(timeout);
      const peer = peers.get(socket);
      if (peer)
        void terminate(peer.child).then(
          () => peers.delete(socket),
          () => console.error('Connector did not exit in time')
        );
    });
    let phase = 'challenge';
    socket.on('message', (data, binary) => {
      if (binary || socket.readyState !== WebSocket.OPEN) return socket.terminate();
      try {
        const msg = JSON.parse(data.toString());
        if (phase === 'challenge' && msg.type === 'enroll') {
          const device = registry.enroll(msg.code, msg.key, msg.proof);
          socket.send(JSON.stringify({ type: 'enrolled', ...device }));
          socket.close();
          return;
        }
        if (phase === 'challenge' && msg.type === 'join') {
          const { name, id, proof } = msg;
          if (
            typeof name !== 'string' ||
            typeof id !== 'string' ||
            !valid(registry.device(name, id).key, proof, 'join', name, id, nonce)
          )
            throw Error();
          const child = fork(
            new URL(import.meta.url.endsWith('.ts') ? './connector.ts' : './connector.js', import.meta.url),
            [],
            {
              execArgv: [],
              env: { PATH: process.env.PATH, STUN_URL: process.env.STUN_URL },
              stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
            }
          );
          phase = 'joining';
          const peer = { name, id, child, active: false };
          peers.set(socket, peer);
          child.on('error', () => socket.terminate());
          child.once('exit', () => {
            peers.delete(socket);
            socket.close(4002);
          });
          child.on('message', (frame: { type: string }) => {
            if (socket.readyState !== WebSocket.OPEN) return;
            if (frame.type === 'offer' && phase === 'joining') {
              phase = 'offered';
              socket.send(JSON.stringify(frame));
            } else if (frame.type === 'active') {
              peer.active = true;
              clearTimeout(timeout);
            }
          });
          child.send({ directory, name, id, nonce, proof });
          return;
        }
        if (phase === 'offered' && msg.type === 'answer' && typeof msg.sdp === 'string') {
          phase = 'answered';
          peers.get(socket)!.child.send({ sdp: msg.sdp, proof: msg.proof });
          return;
        }
        throw Error();
      } catch {
        socket.close(4003);
      }
    });
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  address = `127.0.0.1:${(server.address() as { port: number }).port}`;
  const url = `http://${address}`;
  const heartbeat = setInterval(() => {
    for (const socket of sockets.clients) {
      if (stale.has(socket)) socket.terminate();
      else {
        stale.add(socket);
        socket.once('pong', () => stale.delete(socket));
        socket.ping();
      }
    }
  }, 15000);
  const stale = new WeakSet<WebSocket>();
  return {
    url,
    registry,
    status: () => ({
      url,
      machines: registry.list(),
      connections: [...peers.values()].map(({ name, id, active }) => ({ name, id, active })),
    }),
    async revoke(name: string, id?: string) {
      registry.revoke(name, id);
      const exits = [];
      for (const [socket, p] of peers)
        if (p.name === name && (!id || p.id === id)) {
          socket.close(4004);
          exits.push(terminate(p.child));
        }
      await Promise.all(exits);
    },
    async close() {
      clearInterval(heartbeat);
      const exits = [...peers.values()].map(({ child }) => terminate(child));
      for (const client of sockets.clients) client.terminate();
      sockets.close();
      server.closeAllConnections();
      await Promise.all([...exits, new Promise<void>((r) => server.close(() => r()))]);
    },
  };
}

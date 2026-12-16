import { createServer } from 'node:http';
import { get } from 'node:https';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createSocket } from 'node:dgram';
import assert from 'node:assert/strict';
import { WebSocketServer, WebSocket } from 'ws';

const server = createServer((req, res) => res.end(req.headers.host));
const sockets = new WebSocketServer({ server });
sockets.on('connection', (ws) => ws.on('message', (data) => ws.send(data)));
server.listen(18790, '127.0.0.1');
await once(server, 'listening');
const ca = readFileSync('cert');
const udp = createSocket('udp4');
const deadline = setTimeout(() => {
  console.error('Ingress check timed out');
  process.exit(1);
}, 10000);
try {
  const host = '127.0.0.1:18443';
  const response = await new Promise<string>((resolve, reject) => {
    const request = () =>
      get('https://' + host + '/healthz', { ca }, (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve(body));
      }).on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'ECONNREFUSED') setTimeout(request, 100);
        else reject(err);
      });
    request();
  });
  assert.equal(response, host);
  const client = new WebSocket('wss://' + host + '/connect/signal', { ca });
  await once(client, 'open');
  client.send('ready');
  assert.equal(String((await once(client, 'message'))[0]), 'ready');
  client.close();
  const id = randomBytes(12);
  const request = Buffer.concat([Buffer.from('000100002112a442', 'hex'), id]);
  const send = () => udp.send(request, 3478, '127.0.0.1');
  const retransmit = setInterval(send, 250);
  try {
    send();
    const [reply] = await once(udp, 'message');
    assert.equal(reply.readUInt16BE(0), 0x0101);
    assert.ok(reply.subarray(8, 20).equals(id));
  } finally {
    clearInterval(retransmit);
  }
  console.log('Isolated HTTPS, WebSocket upgrade and UDP STUN binding verified');
} finally {
  clearTimeout(deadline);
  udp.close();
  sockets.close();
  server.close();
  server.closeAllConnections();
}

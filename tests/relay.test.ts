import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket, WebSocketServer } from 'ws';
import { Registry, token } from '../src/access.ts';
import { fallbacks, type Path } from '../src/fallback.ts';
import { slot } from '../src/rendezvous.ts';
import { INITIAL, snapshotCache } from '../src/resume.js';
import { dial } from '../src/session.js';

// Loopback entry after account authorization. Recreate the slot on every
// uplink as the platform does. No network namespace or TURN service required.
async function fixture(t: TestContext) {
  const policy = fallbacks({
    relay: true,
    turnUrls: 'turn:127.0.0.1:3478?transport=udp',
    turnSecret: token(),
  });
  let route: ReturnType<typeof slot>;
  const sockets = new WebSocketServer({ host: '127.0.0.1', port: 0, perMessageDeflate: false });
  sockets.on('connection', (ws, req) => {
    const host = req.url === '/host';
    if (host) route = slot(undefined, policy.machine('test'));
    route.attach(ws, host, true, host ? 'direct' : (req.url!.slice(1) as Path));
  });
  t.after(() => {
    for (const ws of sockets.clients) ws.terminate();
    sockets.close();
  });
  await once(sockets, 'listening');
  const origin = 'ws://127.0.0.1:' + (sockets.address() as { port: number }).port;
  return (path: Path | 'host') => new WebSocket(origin + '/' + path);
}

test(
  'signed relay paces large responses, resumes exact bytes and tears down the upstream',
  { timeout: 25000 },
  async (t) => {
    const open = await fixture(t);
    const directory = mkdtempSync(join(tmpdir(), 't2-attachment-'));
    const canary = token();
    const content = canary + randomBytes(580000).toString('base64') + '🌐'.repeat(1000);
    const snapshot = INITIAL + 'event: snapshot\nid: 4\ndata: ' + content.slice(0, 16384) + '\n\n';
    let body = snapshot,
      posts = 0,
      bytes = 0;
    let markClosed!: () => void;
    let live!: ServerResponse;
    const closed = new Promise<void>((resolve) => {
      markClosed = resolve;
    });
    const upstream = createServer((req, res) => {
      if (req.url!.includes('/events')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if (body) res.end(body);
        else {
          live = res;
          res.on('close', markClosed);
          res.write(INITIAL);
        }
        return;
      }
      if (req.method === 'POST') posts++;
      res.end(content);
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const origin = 'http://127.0.0.1:' + (upstream.address() as { port: number }).port;
    const child = fork('./src/connector.ts', [], { execArgv: [], env: {}, serialization: 'advanced' });
    t.after(() => {
      child.kill();
      upstream.closeAllConnections();
      upstream.close();
      rmSync(directory, { recursive: true, force: true });
    });
    const registry = new Registry(directory);
    const name = 'test',
      nonce = token();
    registry.add(name, origin);
    const host = open('host');
    await once(host, 'message');
    let id = '';
    let lastRecord: Buffer | undefined;
    const send = (frame: object) => host.send(JSON.stringify({ id, frame }));
    function observe(data: Buffer) {
      assert.ok(!data.includes(canary), 'Coordinator must see only protected application data');
      bytes += data.length;
    }
    host.on('message', (data: Buffer, binary) => {
      observe(data);
      if (binary) {
        assert.equal(data.toString('ascii', 0, 36), id);
        child.send(data.subarray(36));
        return;
      }
      const m = JSON.parse(data.toString());
      if (m.open) {
        id = m.id;
        send({ type: 'challenge', nonce, path: m.path, accountCode: registry.pair(name).code });
      } else if (m.frame?.type === 'enroll')
        send({ type: 'enrolled', ...registry.enroll(m.frame.code, m.frame.key, m.frame.proof) });
      else if (m.frame?.type === 'join')
        child.send({ ...m.frame, directory, name, nonce, path: 'websocket' });
      else if (m.frame?.type === 'answer') child.send(m.frame);
      else if (m.closed) child.kill();
    });
    child.on('message', (m: { type: string } | Buffer) => {
      if (Buffer.isBuffer(m)) {
        observe(m);
        lastRecord = m;
        if (host.readyState === WebSocket.OPEN) host.send(Buffer.concat([Buffer.from(id), m]));
      } else if (m.type === 'offer') send(m);
    });
    let ended!: () => void;
    const disconnected = new Promise<void>((resolve) => {
      ended = resolve;
    });
    const client = await dial(null, () => open('websocket'), null, ended, undefined, undefined, {
      path: 'websocket',
      cache: snapshotCache(),
    });
    t.after(() => client.close());
    const url = origin + '/api/agent/sessions/x/events?format=direct-wire-v2';
    const read = async (after = '') => (await client.request(new Request(url + after))).text();
    assert.ok((await read()) === body);
    const before = bytes;
    assert.ok((await read('&after=4')) === body);
    assert.ok(bytes - before < 2048);
    body = snapshot.replace(canary, 'z'.repeat(canary.length));
    assert.ok((await read('&after=4')) === body);
    body = '';
    const stream = await client.request(new Request(url + '&after=4'));
    const reader = stream.body.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), INITIAL);
    // Real incremental SSE writes while the HTTP response stays open.
    // Require complete ordered bytes with fewer round trips than events.
    const events = Array.from({ length: 36 }, (_, i) => `event: live\ndata: ${i}-${canary}🌐\n\n`);
    const emit = (async () => {
      for (const event of events) {
        live.write(event);
        await delay(12);
      }
    })();
    const expected = Buffer.from(events.join(''));
    const pieces: Buffer[] = [];
    let received = 0;
    while (received < expected.length) {
      const read = await reader.read();
      assert.ok(!read.done && read.value.byteLength);
      pieces.push(Buffer.from(read.value));
      received += read.value.byteLength;
    }
    await emit;
    assert.ok(Buffer.concat(pieces).equals(expected));
    assert.ok(pieces.length < events.length / 2);
    // The random part alone exceeds the 512 KiB burst. It must slow down
    // without losing records, replaying the write, or terminating the SSE.
    const result = await client.request(
      new Request(origin + '/api/agent/sessions', {
        method: 'POST',
        body: JSON.stringify({ workspaceId: canary }),
      })
    );
    assert.ok((await result.text()) === content);
    assert.equal(posts, 1);
    await reader.cancel();
    await closed;
    // A later read failure must not erase an event already in a batch.
    const interrupted = (await client.request(new Request(url))).body.getReader();
    assert.equal(new TextDecoder().decode((await interrupted.read()).value), INITIAL);
    const tail = `event: live\ndata: ${canary}🌐\n\n`;
    live.write(tail);
    const disconnect = delay(40).then(() => live.destroy());
    assert.equal(new TextDecoder().decode((await interrupted.read()).value), tail);
    await disconnect;
    await assert.rejects(interrupted.read(), /Upstream interrupted/);
    assert.equal((await client.request(new Request(origin + '/api/term2/credentials'))).status, 403);
    // A duplicated ciphertext must close the attachment before another
    // operation can be admitted. Relay delivery is strictly ordered.
    assert.ok(lastRecord && lastRecord.length >= 24);
    host.send(Buffer.concat([Buffer.from(id), lastRecord]));
    await disconnected;
    await assert.rejects(client.request(new Request(url)), /unavailable/);
    assert.equal(posts, 1);
  }
);

test(
  'one TURN credential per side, bounded attempts across host reconnects, direct remains available',
  { timeout: 7000 },
  async (t) => {
    const open = await fixture(t);
    for (let i = 0; i < 8; i++) {
      const host = open('host');
      await once(host, 'message');
      const incoming = once(host, 'message');
      const browser = open('turn');
      const grant = JSON.parse((await incoming)[0].toString());
      const challenge = JSON.stringify({ id: grant.id, frame: { type: 'challenge', path: 'turn' } });
      host.send(challenge);
      const response = JSON.parse((await once(browser, 'message'))[0].toString());
      assert.ok(
        grant.turn.username && response.turn.username && grant.turn.username !== response.turn.username
      );
      const ended = once(browser, 'close');
      host.send(challenge);
      assert.equal((await ended)[0], 4003);
      host.close();
      await once(host, 'close');
    }
    const host = open('host');
    await once(host, 'message');
    const overflow = open('websocket');
    assert.equal((await once(overflow, 'close'))[0], 4008);
    const incoming = once(host, 'message');
    const direct = open('direct');
    const opened = once(direct, 'open');
    assert.equal(JSON.parse((await incoming)[0].toString()).open, true);
    await opened;
    direct.close();
  }
);

import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import rtc from '@roamhq/wrtc';
import { local } from '../src/local.ts';
import { dial, enroll } from '../src/session.js';

test(
  'machine-bound devices, isolated streams, cancellation, and active revocation',
  { timeout: 25000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'connect-check-'));
    const app = await local(dir, 0);
    const contacted: string[] = [];
    const streams = new Set<import('node:http').ServerResponse>();
    const hosts = ['alpha', 'beta'].map((name) =>
      createServer((req, res) => {
        contacted.push(`${name} ${req.method} ${req.url}`);
        if (req.url === '/api/agent/sessions/events') {
          streams.add(res);
          res.once('close', () => streams.delete(res));
          res.writeHead(200, { 'content-type': 'text/event-stream' }).write('event: open\ndata: {}\n\n');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ name }));
      })
    );
    t.after(async () => {
      await app.close();
      for (const host of hosts) {
        host.closeAllConnections();
        host.close();
      }
      rmSync(dir, { recursive: true, force: true });
    });
    for (const [index, name] of ['alpha', 'beta'].entries()) {
      const host = hosts[index];
      host.listen(0, '127.0.0.1');
      await once(host, 'listening');
      const port = (host.address() as { port: number }).port;
      app.registry.add(name, `http://127.0.0.1:${port}`);
    }
    const ws = () => new WebSocket(app.url.replace('http:', 'ws:') + '/connect/signal', { origin: app.url });
    assert.equal((await fetch(app.url + '/api/agent/sessions')).status, 404);
    assert.equal((await fetch(app.url + '/_next/static/not-a-local-chunk.js')).status, 404);
    const expired = app.registry.pair('alpha');
    const live = app.registry.pair('alpha');
    await assert.rejects(enroll(ws, expired.code), /Pairing failed/);
    const first = await enroll(ws, live.code);
    const second = await enroll(ws, app.registry.pair('beta').code);
    const open = (d: unknown, ended = () => {}) => dial(d, ws, rtc.RTCPeerConnection, ended);
    await assert.rejects(open({ ...first, name: 'beta' }), /Connection closed/);
    await assert.rejects(open({ ...second, key: first.key }), /Connection closed/);
    await assert.rejects(open({ ...first, host: second.host }), /Connection closed/);
    const a = await open(first),
      b = await open(second);
    const request = (path: string) => new Request(app.url + path);
    const sessions = request('/api/agent/sessions');
    try {
      assert.deepEqual(contacted, []);
      for (const path of [
        '/api/term2/oauth/test/login',
        '/api/term2/providers/export',
        '/api/agent/sessions/x/interactions/a%2Fb',
      ]) {
        const denied = await a.request(new Request(app.url + path, { method: 'POST', body: '{}' }));
        assert.equal(denied.status, 403);
      }
      assert.deepEqual(contacted, []);
      const sse = await a.request(request('/api/agent/sessions/events'));
      const closed = once([...streams][0], 'close');
      // Deliberately withhold stream reads while another request runs on that channel.
      assert.equal((await (await a.request(sessions)).json()).name, 'alpha');
      assert.equal((await (await b.request(sessions)).json()).name, 'beta');
      await sse.body.cancel();
      await closed;
      const next = await a.request(request('/api/agent/sessions/events'));
      const gone = once([...streams][0], 'close');
      await app.revoke('alpha', first.id);
      await gone;
      await assert.rejects(next.text());
      await assert.rejects(open(first), /Connection closed/);
      assert.equal((await (await b.request(sessions)).json()).name, 'beta');
    } finally {
      a.close();
      b.close();
    }
  }
);

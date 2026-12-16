import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { rendezvous } from '../src/rendezvous.ts';

test(
  'standalone coordinator accepts one trusted uplink, not a second host or application requests',
  { timeout: 8000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'edge-'));
    const ui = join(dir, 'ui.json');
    writeFileSync(ui, JSON.stringify([['/', 'text/html', Buffer.from('offline UI').toString('base64')]]));
    const token = randomBytes(32).toString('base64url');
    const edge = await rendezvous(ui, token, 0);
    t.after(async () => {
      await edge.close();
      rmSync(dir, { recursive: true, force: true });
    });
    assert.equal(await (await fetch(edge.url)).text(), 'offline UI');
    assert.equal((await fetch(edge.url + '/api/agent/sessions')).status, 404);
    const base = edge.url.replace('http:', 'ws:');
    const host = (key: string) =>
      new WebSocket(base + '/host', { headers: { Authorization: 'Bearer ' + key } });
    const browser = () => new WebSocket(base + '/connect/signal', { origin: edge.url });
    await assert.rejects(once(host('wrong'), 'open'), /401/);
    assert.equal((await once(browser(), 'close'))[0], 4002);
    const owner = host(token);
    assert.deepEqual(JSON.parse(String((await once(owner, 'message'))[0])), { ready: true });
    assert.equal((await once(host(token), 'close'))[0], 4003);
    const attached = once(owner, 'message');
    const client = browser();
    const { id, open } = JSON.parse(String((await attached)[0]));
    assert.equal(open, true);
    const denied = once(client, 'close');
    const removed = once(owner, 'message');
    client.send(JSON.stringify({ type: 'request', path: '/api/agent/sessions' }));
    assert.equal((await denied)[0], 4003);
    assert.deepEqual(JSON.parse(String((await removed)[0])), { id, closed: true });
  }
);

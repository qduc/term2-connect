import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { rendezvous } from '../src/rendezvous.ts';
import { chromium } from 'playwright';

test('pairing cannot submit a key before device storage is ready', { timeout: 10000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pair-'));
  const bundle = join(dir, 'ui.json');
  writeFileSync(bundle, '[]');
  const server = await rendezvous(bundle, randomBytes(32).toString('base64url'), 0);
  t.after(async () => {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  // Delay delivery of the real IndexedDB success event until the test releases it.
  const pending = await browser.newPage();
  await pending.addInitScript(() => {
    const original = IDBFactory.prototype.open;
    Object.defineProperty(indexedDB, 'open', {
      value: function (...args: Parameters<typeof original>) {
        const request = original.apply(indexedDB, args);
        request.addEventListener('success', (event) => {
          event.stopImmediatePropagation();
          document.addEventListener('release-storage', () => request.onsuccess?.call(request, event), {
            once: true,
          });
          document.documentElement.dataset.blocked = 'yes';
        });
        return request;
      },
    });
  });
  await pending.goto(server.url + '/connect/devices.html');
  await pending.locator('html[data-blocked=yes]').waitFor({ state: 'attached', timeout: 3000 });
  assert.equal(await pending.locator('#code').isDisabled(), true);
  assert.equal(await pending.locator('button').isDisabled(), true);
  await pending.evaluate(() => document.dispatchEvent(new Event('release-storage')));
  await pending.fill('#code', 'fixture-only', { timeout: 3000 });
  await pending.getByRole('button', { name: 'Pair' }).click({ timeout: 3000 });
  await pending.getByText(/Could not pair/).waitFor({ timeout: 3000 });
  assert.equal(new URL(pending.url()).search, '');
});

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

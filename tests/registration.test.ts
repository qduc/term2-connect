import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { platform, stunEndpoint } from '../src/platform.ts';
import { ownerCode } from '../src/owner.ts';

test('registration approval, single use, conflicts and live host mode', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 't2registration-'));
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const origin = `http://127.0.0.1:${port}`;
  const bundle = join(dir, 'ui.json');
  const legacyBundle = join(dir, 'legacy.json');
  const entry = (name: string) => JSON.stringify([['/', 'text/html', Buffer.from(name).toString('base64')]]);
  writeFileSync(bundle, entry('compact'));
  writeFileSync(legacyBundle, entry('legacy'));
  const managed = 'https://connect.term2.dev';
  const stun = stunEndpoint(managed, '');
  assert.equal(stun, 'stun:stun.cloudflare.com:3478');
  assert.equal(stunEndpoint(managed), stun);
  assert.equal(stunEndpoint(managed, 'off'), undefined);
  assert.equal(stunEndpoint(managed, 'stun:custom.example:3478'), 'stun:custom.example:3478');
  assert.equal(stunEndpoint(origin), undefined);
  const edge = await platform({ directory: join(dir, 'data'), origin, port, bundle, legacyBundle, stun });
  t.after(async () => {
    await edge.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const login = await fetch(origin + '/auth/owner', {
    method: 'POST',
    headers: { origin, 'x-term2-action': '1' },
    body: ownerCode(join(dir, 'data')),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const action = { origin, cookie, 'x-term2-action': '1' };
  const start = async (name: string) => {
    const res = await fetch(origin + '/register/start?name=' + name, { method: 'POST' });
    assert.equal(res.status, 201);
    return res.json() as Promise<{ code: string; deviceCode: string }>;
  };
  const poll = (code: string) =>
    fetch(origin + '/register/poll', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + code },
    });
  const request = await start('laptop');
  assert.equal((await poll(request.deviceCode)).status, 202);
  const preview = (headers: Record<string, string>) =>
    fetch(origin + '/register/preview', { method: 'POST', headers, body: request.code });
  const approve = (body: string, headers: Record<string, string>) =>
    fetch(origin + '/register/approve', { method: 'POST', headers, body });
  assert.equal((await preview({})).status, 401);
  assert.deepEqual(await (await preview(action)).json(), { name: 'laptop' });
  assert.equal((await approve(request.code, { cookie })).status, 403);
  assert.equal((await approve(request.code, action)).status, 200);
  const approved = await poll(request.deviceCode);
  assert.equal(approved.status, 200);
  const machine = (await approved.json()) as { id: string; name: string; token: string };
  assert.equal(machine.name, 'laptop');
  assert.equal((await poll(request.deviceCode)).status, 410);
  const host = (automatic: boolean, compact = false) =>
    new WebSocket(origin.replace('http:', 'ws:') + '/host', {
      headers: {
        authorization: 'Bearer ' + machine.token,
        ...(automatic ? { 'x-term2-account-access': '1' } : {}),
        ...(compact ? { 'x-term2-agent-view': '1' } : {}),
      },
    });
  const current = host(true);
  const [ready] = await once(current, 'message');
  assert.deepEqual(JSON.parse(ready.toString()), { ready: true, stun });
  assert.equal((await fetch(origin + '/connect/ice')).status, 401);
  const ice = await fetch(origin + '/connect/ice', { headers: { cookie } });
  assert.deepEqual(await ice.json(), { stun });
  const machines = async () => (await (await fetch(origin + '/me', { headers: { cookie } })).json()).machines;
  assert.equal((await machines())[0].accountAccess, true);
  const open = () => fetch(origin + '/?machine=' + machine.id + '&account=1', { headers: { cookie } });
  assert.equal(await (await open()).text(), 'legacy');
  const closed = once(current, 'close');
  current.close();
  await closed;
  const updated = host(true, true);
  await once(updated, 'message');
  assert.equal(await (await open()).text(), 'compact');
  const disconnected = once(updated, 'close');
  updated.close();
  await disconnected;
  const normal = host(false);
  const [manual] = await once(normal, 'message');
  assert.equal(await (await fetch(origin + '/', { headers: { cookie } })).text(), 'legacy');
  assert.deepEqual(JSON.parse(manual.toString()), { ready: true });
  assert.equal((await machines())[0].accountAccess, undefined);
  normal.close();
  const conflict = await start('laptop');
  assert.equal((await approve(conflict.code, action)).status, 200);
  assert.equal((await poll(conflict.deviceCode)).status, 409);
  assert.equal((await poll(conflict.deviceCode)).status, 410);
  const expired = await start('expired');
  const now = Date.now;
  try {
    Date.now = () => now() + 301_000;
    assert.equal((await poll(expired.deviceCode)).status, 410);
    assert.equal(
      (await fetch(origin + '/register/preview', { method: 'POST', body: expired.code, headers: action }))
        .status,
      410
    );
  } finally {
    Date.now = now;
  }
});

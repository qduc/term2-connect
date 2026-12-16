import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { chromium } from 'playwright';
import { WebSocket } from 'ws';
import { platform } from '../src/platform.ts';
import { database, digest, secret } from '../src/database.ts';

async function hostReady(socket: WebSocket) {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
  try {
    const [data] = await Promise.race([
      once(socket, 'message', { signal }),
      once(socket, 'close', { signal }).then(([code]) => {
        throw Error(`Host closed before ready (${code})`);
      }),
    ]);
    assert.equal(JSON.parse(data.toString()).ready, true);
  } finally {
    controller.abort();
  }
}

test(
  'GitHub login, owner-scoped routing, account exclusion, removal and logout',
  { timeout: 45000 },
  async (t) => {
    const directory = process.env.PGHOST!;
    assert.match(directory, /^\/tmp\/t2pg\.[\w]+$/);
    const databaseUrl = `postgresql://postgres@localhost/postgres?host=${encodeURIComponent(directory)}`;
    const bundle = join(directory, 'ui.json');
    const full = process.env.TERM2_TEST_ACCOUNTS_FULL === '1';
    if (full) {
      await import('../../term2/tests/helpers/isolate-test-env.ts');
      const { prepareUI } = await import('../src/ui.ts');
      writeFileSync(
        bundle,
        JSON.stringify(
          Array.from(await prepareUI(), ([path, item]) => [path, item.mime, item.data.toString('base64')])
        )
      );
    } else writeFileSync(bundle, '[]');
    const codes = new Map<string, { challenge: string; user: number }>();
    let user = 100;
    const provider = createServer(async (req, res) => {
      const url = new URL(req.url!, 'http://127.0.0.1');
      if (url.pathname === '/login/oauth/authorize') {
        const p = url.searchParams;
        const dest = new URL(p.get('redirect_uri')!);
        const code = secret();
        codes.set(code, { challenge: p.get('code_challenge')!, user });
        dest.searchParams.set('code', code);
        dest.searchParams.set('state', p.get('state')!);
        res.writeHead(302, { location: dest.href }).end();
        return;
      }
      if (url.pathname === '/login/oauth/access_token') {
        let body = '';
        for await (const part of req) body += part;
        const p = new URLSearchParams(body);
        const code = p.get('code')!;
        const row = codes.get(code);
        codes.delete(code);
        if (!row || p.get('client_secret') !== 'fixture' || row.challenge !== digest(p.get('code_verifier')!))
          return res.writeHead(400).end();
        return res.end(JSON.stringify({ access_token: String(row.user) }));
      }
      if (url.pathname === '/user')
        return res.end(JSON.stringify({ id: Number(req.headers.authorization?.slice(7)) }));
      res.writeHead(404).end();
    });
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const fixture = `http://127.0.0.1:${(provider.address() as { port: number }).port}`;
    const port = Number(process.env.ACCOUNT_TEST_PORT ?? 18790);
    const origin = `http://127.0.0.1:${port}`;
    const config = {
      databaseUrl,
      bundle,
      port,
      origin,
      fixture,
      clientId: 'test',
      clientSecret: 'fixture',
      allowedIds: new Set(['100']),
    };
    let edge = await platform(config);
    const browser = await chromium.launch();
    t.after(async () => {
      await browser.close();
      await edge.close();
      provider.closeAllConnections();
      provider.close();
    });
    await assert.rejects(platform(config), /Another coordinator is active/);
    const login = async (id: number) => {
      user = id;
      const page = await browser.newPage();
      page.setDefaultTimeout(5000);
      await page.goto(origin + '/account');
      await page.getByText('Sign in with GitHub').click();
      if (id === 300) {
        await page.getByText(/Sign in failed/).waitFor();
        return page;
      }
      await page.getByText('Manual setup for older hosts').click();
      await page.getByLabel('Register a host').fill('dev');
      await page.getByRole('button', { name: 'Add', exact: true }).click();
      await page.getByText(/Save this token/).waitFor();
      return page;
    };
    assert.equal((await fetch(origin + '/auth/callback?state=bad&code=bad')).status, 403);
    const denied = await login(300);
    assert.equal((await denied.request.get(origin + '/me')).status(), 401);
    const alice = await login(100);
    await edge.close();
    const customerConfig = { ...config, allowedIds: 'all-github-users' as const };
    edge = await platform(customerConfig);
    const bob = await login(200);
    const machine = async (page: typeof alice) =>
      (await (await page.request.get(origin + '/me')).json()).machines[0];
    const a = await machine(alice),
      b = await machine(bob);
    assert.notEqual(a.id, b.id);
    assert.equal(a.name, b.name);
    const token = (await alice.locator('output').innerText()).split(' ').at(-1)!;
    const bobToken = (await bob.locator('output').innerText()).split(' ').at(-1)!;
    const db = await database(databaseUrl);
    try {
      assert.equal(
        (await db.query('SELECT token_hash FROM machines WHERE id=$1', [a.id])).rows[0].token_hash,
        digest(token)
      );
      assert.equal((await db.query('SELECT count(*) FROM login_attempts')).rows[0].count, '0');
    } finally {
      await db.end();
    }
    await edge.close();
    edge = await platform(customerConfig);
    assert.equal((await machine(alice)).id, a.id);
    const base = origin.replace('http:', 'ws:');
    const uplink = () => new WebSocket(base + '/host', { headers: { authorization: 'Bearer ' + token } });
    const host = uplink();
    await hostReady(host);
    assert.equal((await machine(alice)).online, true);
    assert.equal((await machine(bob)).online, false);
    const client = async (page: typeof alice, id: string) => {
      const cookies = await page.context().cookies(origin);
      return new WebSocket(base + '/connect/signal?machine=' + id, {
        origin,
        headers: { cookie: cookies.map((c) => c.name + '=' + c.value).join('; ') },
      });
    };
    await assert.rejects(once(await client(bob, a.id), 'open'), /403/);
    const headers = { origin, 'x-term2-action': '1' };
    const start = async (name: string) => {
      const response = await fetch(origin + '/register/start?name=' + name, { method: 'POST' });
      assert.equal(response.status, 201);
      return response.json() as Promise<{ code: string; deviceCode: string }>;
    };
    const poll = (deviceCode: string) =>
      fetch(origin + '/register/poll', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + deviceCode },
      });
    assert.equal(
      (await fetch(origin + '/register/start?name=x', { method: 'POST', headers: { origin } })).status,
      403
    );
    const registration = await start('automatic');
    assert.equal((await poll(registration.deviceCode)).status, 202);
    assert.equal(
      (await fetch(origin + '/register/preview', { method: 'POST', body: registration.code })).status,
      401
    );
    const desktop = await browser.newPage();
    desktop.setDefaultTimeout(5000);
    user = 100;
    await desktop.goto(origin + '/account#activate=' + registration.code);
    await desktop.getByText('Sign in with GitHub').click();
    await desktop.getByText('Computer: automatic').waitFor();
    assert.equal(desktop.url(), origin + '/account');
    await desktop.getByText('Code: ' + registration.code).waitFor();
    assert.equal((await poll(registration.deviceCode)).status, 202);
    await desktop.getByRole('button', { name: 'Confirm trust' }).click();
    await desktop.getByText(/Computer approved/).waitFor();
    await desktop.close();
    const approved = await poll(registration.deviceCode);
    assert.equal(approved.status, 200);
    const automatic = await approved.json();
    assert.equal(automatic.name, 'automatic');
    assert.equal((await poll(registration.deviceCode)).status, 410);
    const autoHost = new WebSocket(base + '/host', {
      headers: { authorization: 'Bearer ' + automatic.token, 'x-term2-account-access': '1' },
    });
    await hostReady(autoHost);
    await alice.reload();
    assert.equal(
      await alice
        .locator('article')
        .filter({ hasText: 'automatic' })
        .getByRole('link', { name: 'Open' })
        .getAttribute('href'),
      '/?machine=' + automatic.id + '&account=1'
    );
    const autoEnd = once(autoHost, 'close');
    autoHost.close();
    await autoEnd;
    const normalHost = new WebSocket(base + '/host', {
      headers: { authorization: 'Bearer ' + automatic.token },
    });
    await hostReady(normalHost);
    const rows = (await (await alice.request.get(origin + '/me')).json()).machines;
    assert.equal(rows.find((m: { id: string }) => m.id === automatic.id).accountAccess, undefined);
    normalHost.close();
    const conflict = await start('dev');
    assert.equal(
      (await alice.request.post(origin + '/register/approve', { headers, data: conflict.code })).status(),
      200
    );
    assert.equal((await poll(conflict.deviceCode)).status, 409);
    assert.equal((await poll(conflict.deviceCode)).status, 410);
    assert.equal(
      (await alice.request.post(origin + '/remove?id=' + automatic.id, { headers })).status(),
      200
    );
    assert.equal((await bob.request.post(origin + '/remove?id=' + a.id, { headers })).status(), 404);
    assert.equal((await alice.request.post(origin + '/remove?id=' + a.id)).status(), 403);
    if (full) {
      const { launchWebApp } = await import('../../term2/tests/web-client/browser/launch.ts');
      const { local } = await import('../src/local.ts');
      const { uplink } = await import('../src/uplink.ts');
      const app = await launchWebApp({ scripts: { 'test account': [{ text: 'Authenticated end to end' }] } });
      const hostService = await local(join(directory, 'machine'), 0);
      const offline = once(host, 'close');
      host.close();
      await offline;
      let disconnect = () => {};
      try {
        hostService.registry.add('dev', app.origin);
        const { code } = hostService.registry.pair('dev');
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(Error('Host not connected')), 5000);
          disconnect = uplink(hostService.url, origin, token, (online) => {
            if (online) {
              clearTimeout(timer);
              resolve();
            }
          });
        });
        const owner = await browser.newPage();
        owner.setDefaultTimeout(6000);
        await owner.goto(app.origin);
        for (const name of ['Add folder', 'Open ' + app.workspaceName, 'Add ' + app.workspaceName])
          await owner.getByRole('button', { name, exact: true }).click();
        await owner.getByRole('heading', { name: 'New chat' }).waitFor();
        await owner.close();
        await alice.reload();
        await alice.getByRole('link', { name: 'Open' }).click();
        await alice.fill('#code', code);
        await alice.getByRole('button', { name: 'Pair' }).click();
        await alice.getByRole('textbox', { name: 'Message' }).fill('test account');
        await alice.getByRole('button', { name: 'Send message' }).click();
        await alice.getByText('Authenticated end to end', { exact: true }).waitFor();
        assert.equal(app.model.turn('test account').length, 1);
        await alice.goto(origin + '/account');
      } finally {
        disconnect();
        await hostService.close();
        await app.close();
      }
    }
    const current = full ? uplink() : host;
    if (full) await hostReady(current);
    const live = await client(alice, a.id);
    await once(live, 'open');
    const end = once(live, 'close');
    // Hold Bob's valid host lookup across Alice's logout. A stale admission
    // must be retried, not classified as a revoked machine credential.
    const pool = await database(databaseUrl);
    const blocker = await pool.connect();
    const bobHost = () => new WebSocket(base + '/host', { headers: { authorization: 'Bearer ' + bobToken } });
    try {
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE machines IN ACCESS EXCLUSIVE MODE');
      const pending = bobHost();
      const result = once(pending, 'open').catch((error: Error) => error.message);
      const deadline = AbortSignal.timeout(5000);
      while (
        !(
          await blocker.query(
            'SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))'
          )
        ).rowCount
      )
        await delay(10, undefined, { signal: deadline });
      await alice.getByText('Sign out').click();
      await end;
      await blocker.query('COMMIT');
      assert.match(String(await result), /503/);
      const retry = bobHost();
      await hostReady(retry);
      retry.close();
    } finally {
      blocker.release(true);
      await pool.end();
    }
    assert.equal((await alice.request.get(origin + '/me')).status(), 401);
    await alice.getByText('Sign in with GitHub').waitFor();
    user = 100;
    await alice.getByText('Sign in with GitHub').click();
    const lost = once(current, 'close');
    alice.on('dialog', (d) => d.accept());
    await alice.locator('.machine-menu summary').click();
    await alice.getByText('Remove').click();
    await lost;
    await assert.rejects(once(uplink(), 'open'), /403/);
    assert.equal((await machine(bob)).id, b.id);
    for (let i = 0; i < 60; i++)
      await fetch(origin + '/auth/login', { redirect: 'manual' }).then((r) => r.body?.cancel());
    assert.equal((await fetch(origin + '/auth/login', { redirect: 'manual' })).status, 429);
  }
);

import '../../term2/tests/helpers/isolate-test-env.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, rmSync, statSync, readFileSync } from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { chromium } from 'playwright';
import { launchWebApp } from '../../term2/tests/web-client/browser/launch.ts';

test(
  'one volume, no external account: sign in, connect a host, restart, pair, chat and revoke',
  { timeout: 60000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 't2owner-'));
    const cli = process.env.TERM2_TEST_INSTALLED_CLI ?? 'src/cli.ts';
    const port = '18897',
      origin = 'http://127.0.0.1:' + port;
    const env = {
      ...process.env,
      CONNECT_DATA: join(dir, 'data'),
      CONNECT_UI: join(dir, 'ui.json'),
      PORT: port,
      TERM2_CONNECT_DIR: join(dir, 'host'),
    };
    const run = async (...args: string[]) =>
      (await promisify(execFile)(process.execPath, args, { env, timeout: 12000 })).stdout.trim();
    function start(...args: string[]) {
      const proc = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'inherit'] });
      const exit = once(proc, 'exit');
      const ready = Promise.race([
        once(proc.stdout, 'data', { signal: AbortSignal.timeout(10000) }),
        exit.then(() => {
          if (proc.exitCode !== 0) throw Error('Server failed');
        }),
      ]);
      return {
        proc,
        ready,
        stop: async () => {
          if (proc.exitCode === null && proc.signalCode === null) proc.kill();
          await exit;
        },
      };
    }
    const app = await launchWebApp({ scripts: { 'hello owner': [{ text: 'Self-hosted response' }] } });
    const browser = await chromium.launch();
    let edge: ReturnType<typeof start> | undefined, host: ReturnType<typeof start> | undefined;
    t.after(async () => {
      await browser.close();
      await host?.stop();
      await edge?.stop();
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    });
    await run('src/export-ui.ts', env.CONNECT_UI);
    edge = start('src/self-host.ts');
    await edge.ready;
    await assert.rejects(run('src/self-host.ts'), /Another coordinator is active/);
    await assert.rejects(run('src/self-host.ts', 'reset-sessions'), /Another coordinator is active/);
    const page = await browser.newPage();
    page.setDefaultTimeout(6000);
    await page.goto(origin + '/account');
    const obsolete = await run('src/self-host.ts', 'owner-code');
    const code = await run('src/self-host.ts', 'owner-code');
    const exchange = (body: string) =>
      page.request.post(origin + '/auth/owner', { headers: { origin, 'x-term2-action': '1' }, data: body });
    assert.equal((await exchange(obsolete)).status(), 403);
    assert.equal((await page.request.post(origin + '/auth/owner', { data: code })).status(), 403);
    await page.getByLabel('One-time owner code').fill(code);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByText('Manual setup for older hosts').click();
    await page.getByLabel('Register a host').fill('laptop');
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    await page.getByText(/Save this token/).waitFor();
    assert.equal((await exchange(code)).status(), 403);
    const token = (await page.locator('output').innerText()).split(' ').at(-1)!;
    const link = () => {
      const p = promisify(execFile)(process.execPath, [cli, 'link', origin], { env, timeout: 4000 });
      p.child.stdin!.end(token);
      return p;
    };
    await link();
    await assert.rejects(link(), /EEXIST/);
    assert.equal(statSync(join(env.TERM2_CONNECT_DIR, 'uplink.json')).mode & 0o777, 0o600);
    await edge.stop();
    const bytes = readFileSync(join(env.CONNECT_DATA, 'connect.sqlite'));
    assert.ok(!bytes.includes(token) && !bytes.includes(code));
    edge = start('src/self-host.ts');
    await edge.ready;
    host = start(cli, 'serve', '0');
    await host.ready;
    const owner = await browser.newPage();
    owner.setDefaultTimeout(6000);
    await owner.goto(app.origin);
    for (const name of ['Add folder', 'Open ' + app.workspaceName, 'Add ' + app.workspaceName])
      await owner.getByRole('button', { name, exact: true }).click();
    await owner.getByRole('heading', { name: 'New chat' }).waitFor();
    await owner.close();
    const grant = JSON.parse(await run(cli, 'enable', 'laptop', app.origin));
    await page.reload();
    await page.getByRole('link', { name: 'Open' }).click();
    await page.fill('#code', grant.code);
    await page.getByRole('button', { name: 'Pair' }).click();
    await page.waitForURL(origin + '/');
    await page.getByRole('textbox', { name: 'Message' }).fill('hello owner', { timeout: 30000 });
    await page.getByRole('button', { name: 'Send message' }).click();
    await page.getByText('Self-hosted response', { exact: true }).waitFor();
    assert.equal(app.model.turn('hello owner').length, 1);
    await page.goto(origin + '/account');
    page.on('dialog', (dialog) => dialog.accept());
    await page.locator('.machine-menu summary').click();
    await page.getByText('Remove').click();
    await page.getByText('Machine removed.').waitFor();
    await page.getByText('Sign out').click();
    await page.getByLabel('One-time owner code').waitFor();
    assert.equal((await page.request.get(origin + '/me')).status(), 401);
    const other = await browser.newPage();
    const login = await run('src/self-host.ts', 'owner-code');
    const second = await other.request.post(origin + '/auth/owner', {
      headers: { origin, 'x-term2-action': '1' },
      data: login,
    });
    assert.equal(second.status(), 200);
    const unused = await run('src/self-host.ts', 'owner-code');
    await edge.stop();
    await run('src/self-host.ts', 'reset-sessions');
    edge = start('src/self-host.ts');
    await edge.ready;
    assert.equal((await other.request.get(origin + '/me')).status(), 401);
    assert.equal((await exchange(unused)).status(), 403);
  }
);

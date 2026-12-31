import '../../term2/tests/helpers/isolate-test-env.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { launchWebApp } from '../../term2/tests/web-client/browser/launch.ts';
import { platform } from '../src/platform.ts';
import { ownerCode } from '../src/owner.ts';

for (const revoke of process.env.TERM2_TEST_RELAY === '1' ? ['relay'] : ['account', 'local'])
  test(
    `personal control: enroll CLI, Open without pairing, chat, resume and revoke via ${revoke}`,
    { timeout: 60000 },
    async (t) => {
      const directory = mkdtempSync(join(tmpdir(), 't2personal-'));
      const bundle = join(directory, 'ui.json');
      const cli = resolve('../term2/dist/cli.js');
      const origin = 'http://127.0.0.1:18896';
      const run = promisify(execFile);
      await run(process.execPath, ['src/export-ui.ts', bundle]);
      const relay = revoke === 'relay';
      const start = () => platform({ directory, bundle, origin, port: 18896, relay: revoke !== 'account' });
      let edge = await start();
      t.after(async () => {
        await edge.close();
        rmSync(directory, { force: true, recursive: true });
      });
      const browser = await chromium.launch();
      t.after(() => browser.close());
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
      const page = await context.newPage();
      page.setDefaultTimeout(10000);
      await page.goto(origin + '/account');
      await page.getByLabel('One-time owner code').fill(ownerCode(directory));
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await page.locator('#device-code').waitFor();
      let hostEnv: NodeJS.ProcessEnv;
      const app = await launchWebApp({
        scripts: {
          'hello personal': [
            { text: 'Personal response', hold: 'offline', afterHoldText: ' after reconnect' },
          ],
        },
        async enroll(env) {
          hostEnv = env;
          if (revoke === 'local') env.TERM2_CONNECT_DIRECT_ONLY = '1';
          const login = run(
            process.execPath,
            [cli, '--login-connect', '--origin', origin, '--name', 'laptop'],
            { env, timeout: 15000 }
          );
          const [message] = await Promise.race([
            once(login.child.stdout!, 'data'),
            login.then(() => {
              throw Error('No code');
            }),
          ]);
          const code = message.toString().match(/enter code (\w+)/)?.[1];
          assert.ok(code);
          await page.locator('#device-code').fill(code);
          await page.getByText('Preview', { exact: true }).click();
          await page.getByText('Computer: laptop').waitFor();
          await page.locator('#confirm-trust').click();
          await login;
          assert.equal(statSync(join(env.TERM2_CONFIG_DIR!, 'connect/machine.json')).mode & 0o777, 0o600);
        },
      });
      t.after(() => app.close());
      const local = await browser.newPage();
      await local.goto(app.origin);
      for (const name of ['Add folder', 'Open ' + app.workspaceName, 'Add ' + app.workspaceName])
        await local.getByRole('button', { name, exact: true }).click();
      await local.getByRole('heading', { name: 'New chat' }).waitFor();
      assert.match(app.output(), /Remote online/);
      const policy = await page.evaluate(async () => {
        const { machines } = await (await fetch('/me')).json();
        return { paths: machines[0].paths ?? [], id: machines[0].id };
      });
      assert.deepEqual(policy.paths, relay ? ['websocket'] : []);
      if (revoke === 'local') {
        const refused = await page.evaluate(
          (id) =>
            new Promise<number>((resolve) => {
              const ws = new WebSocket('/connect/signal?machine=' + id + '&path=websocket');
              ws.onclose = (e) => resolve(e.code);
            }),
          policy.id
        );
        assert.equal(refused, 4002);
      }
      if (relay) {
        // Refuse only the direct signaling socket. The real browser, relay,
        // coordinator and built host handle negotiation and stream recovery.
        await page.routeWebSocket(
          (url) => url.pathname === '/connect/signal' && !url.searchParams.has('path'),
          (socket) => socket.close({ code: 4002 })
        );
        await page.reload();
        await page.getByRole('button', { name: 'Test connection' }).click();
        const dialog = page.getByRole('dialog');
        await dialog.getByText(/Test complete/).waitFor();
        assert.match(await dialog.locator('pre').innerText(), /Encrypted WebSocket relay.*Connected/);
        await dialog.getByRole('button', { name: 'Close' }).click();
        await page.route('**/connect/ice', (route) => route.abort('failed'));
      }
      if (revoke === 'account') {
        const testLink = page.getByRole('button', { name: 'Test connection' });
        const dialog = page.getByRole('dialog');
        const report = dialog.locator('pre');
        await page.route(
          '**/connect/ice',
          (route) => route.fulfill({ status: 503, body: 'private fixture' }),
          { times: 1 }
        );
        await testLink.click();
        await dialog.getByText(/Settings HTTP 503/).waitFor();
        assert.doesNotMatch(await report.innerText(), /private fixture/);
        await dialog.getByRole('button', { name: 'Close' }).click();
        await testLink.click();
        await dialog.getByText(/Test complete/).waitFor({ timeout: 35000 });
        const summary = await report.innerText();
        assert.match(
          summary,
          /Offer verified[\s\S]*Computer[\s\S]*Browser[\s\S]*Answer sent[\s\S]*Data channel open/
        );
        assert.doesNotMatch(
          summary,
          /laptop|candidate:|fingerprint|private fixture|Settings HTTP|[0-9]+\.[0-9]+\.[0-9]+\.|::|[a-z0-9]{30}/i
        );
        await dialog.getByRole('button', { name: 'Close' }).click();
      }
      await page.getByRole('link', { name: 'Open' }).click();
      const computer = page.getByRole('button', { name: 'laptop · Connected' });
      const message = page.getByRole('textbox', { name: 'Message' });
      const waitForWorkspace = async () => {
        await computer.waitFor();
        await page.locator('html[data-link-state="connected"]').waitFor();
        await message.waitFor({ timeout: 20000 });
        assert.equal(
          await page.evaluate(() => window.__TERM2_REMOTE_STATE__?.path),
          relay ? 'websocket' : 'direct'
        );
      };
      await waitForWorkspace();
      assert.equal(await computer.evaluate((el) => getComputedStyle(el, '::before').width), '7px');
      await computer.click();
      await page.getByRole('menuitem', { name: 'Switch computers' }).click();
      // Simulate a shell that already fired ready before browser.js loaded.
      if (revoke === 'account')
        await page.addInitScript(() => {
          window.addEventListener('term2-remote-ready', (event) => event.stopImmediatePropagation());
        });
      // Lose the first startup frame on a real direct channel. The replacement
      // attachment must restore the workspace, not just the Connected badge.
      if (revoke === 'local')
        await page.addInitScript(() => {
          const send = RTCDataChannel.prototype.send;
          RTCDataChannel.prototype.send = function () {
            RTCDataChannel.prototype.send = send;
            document.documentElement.dataset.droppedStartup = '1';
          };
        });
      await page.getByRole('link', { name: 'Open' }).click();
      await waitForWorkspace();
      if (revoke === 'local')
        assert.equal(await page.locator('html').getAttribute('data-dropped-startup'), '1');
      await message.fill('hello personal');
      assert.equal(await page.evaluate(() => fetch.toString().includes('[native code]')), true);
      await page.getByRole('button', { name: 'Send message' }).click();
      await app.model.held('offline');
      await edge.close();
      await page.getByText(/Disconnected/).waitFor();
      await page.locator('html[data-link-state="disconnected"]').waitFor();
      assert.equal((await fetch(app.origin + '/api/agent/workspaces')).status, 200);
      app.model.release('offline');
      edge = await start();
      await page.getByText('Personal response after reconnect', { exact: true }).waitFor({ timeout: 20000 });
      await page.reload();
      await page.getByText('Personal response after reconnect', { exact: true }).waitFor();
      assert.equal(app.model.turn('hello personal').length, 1);
      if (revoke !== 'local') {
        const account = await page.context().newPage();
        await account.goto(origin + '/account');
        account.once('dialog', (dialog) => dialog.accept());
        await account.locator('.machine-menu summary').click();
        await account.getByText('Remove', { exact: true }).click();
        await account.getByText('Machine removed.').waitFor();
      } else await run(process.execPath, [cli, '--logout-connect'], { env: hostEnv! });
      await page.getByText(/Disconnected/).waitFor();
      assert.equal((await fetch(app.origin + '/api/agent/workspaces')).status, 200);
      if (revoke === 'local') {
        await page.getByRole('button', { name: 'laptop · Disconnected' }).click();
        await page.getByRole('menuitem', { name: 'Disconnect' }).click();
        await page.locator('article').filter({ hasText: 'laptop' }).getByText('Offline').waitFor();
        assert.equal(await page.evaluate(() => sessionStorage.getItem('term2-account')), null);
      } else {
        const signal = AbortSignal.timeout(5000);
        while (!app.output().includes('Remote registration refused')) await delay(25, undefined, { signal });
      }
    }
  );

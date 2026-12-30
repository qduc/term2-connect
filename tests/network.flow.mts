import '../../term2/tests/helpers/isolate-test-env.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { chromium, type WebSocket } from 'playwright';
import { launchWebApp } from '../../term2/tests/web-client/browser/launch.ts';
import { ownerCode } from '../src/owner.ts';
import { control, counters, dist, launchNetworkBrowser, networkOrigin as origin } from './network-lab.mts';

const long = process.env.TERM2_TEST_SOAK === 'turn';
const soak = long || process.env.TERM2_TEST_SOAK === '1';
const hopMs = Number(process.env.TERM2_TEST_HOP_MS ?? 7);
// The 99 ms journey can take almost three minutes before adding the idle
// interval and scheduled retry. Keep the regular journey's original limit.
const suiteTimeout = (long ? 885000 : 198000) + (soak && hopMs > 30 ? 120000 : 0);
const root = process.env.TERM2_TEST_LAB!;
const run = promisify(execFile);

test(
  'two NAT gateways, TURN over UDP or TCP, HTTPS-only chat and path recovery',
  { timeout: suiteTimeout },
  async (t) => {
    const bundle = join(root, 'ui.json');
    const cli = join(dist, 'cli.js');
    const cert = join(root, 'cert');
    await run(process.execPath, ['src/export-ui.ts', bundle], {
      timeout: 15000,
      env: { ...process.env, TERM2_DIST: dist },
    });
    const browser = await launchNetworkBrowser((fn) => t.after(fn));
    t.after(() => browser.close());
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
    const admin = await context.newPage();
    await admin.goto(origin + '/account');
    await admin.getByLabel('One-time owner code').fill(ownerCode(root));
    await admin.getByRole('button', { name: 'Sign in', exact: true }).click();
    await admin.locator('#device-code').waitFor();
    const modes = ['direct', 'symmetric', 'tcp', 'https'];
    const medium = randomBytes(6144).toString('base64').replaceAll('/', 'z');
    const large = randomBytes(49152).toString('base64').replaceAll('/', 'z');
    const app = await launchWebApp({
      scripts: {
        ...Object.fromEntries(modes.map((mode) => ['hello ' + mode, [{ text: 'Verified ' + mode }]])),
        'eight kib': [{ text: medium }],
        'sixty four kib': [{ text: large }],
        'short again': [{ text: 'Small response' }],
        'after expiry': [{ text: 'Session is still live' }],
        'back online': [{ text: 'Direct works again' }],
        'moving networks': [{ text: 'Moving', hold: 'changing', afterHoldText: ' completed' }],
        'on the relay': [{ text: 'Still here' }],
      },
      async enroll(env) {
        env.NODE_EXTRA_CA_CERTS = cert;
        const login = run(
          process.execPath,
          [cli, '--login-connect', '--origin', origin, '--name', 'laptop'],
          { env, timeout: 18000 }
        );
        const [message] = await Promise.race([
          once(login.child.stdout!, 'data'),
          login.then(() => {
            throw Error('No code');
          }),
        ]);
        const code = message.toString().match(/enter code (\w+)/)?.[1];
        assert.ok(code);
        await admin.locator('#device-code').fill(code);
        await admin.getByText('Preview', { exact: true }).click();
        await admin.getByText('Computer: laptop').waitFor();
        await admin.locator('#confirm-trust').click();
        await login;
      },
    });
    t.after(() => {
      app.model.release('changing');
      return app.close();
    });
    // The enrollment page polls /me every five seconds. Close it so its
    // presence traffic cannot be charged to the remote chat in our counters.
    await admin.close();
    const owner = await chromium.launch();
    t.after(() => owner.close());
    const local = await owner.newPage();
    await local.goto(app.origin);
    for (const name of ['Add folder', 'Open ' + app.workspaceName, 'Add ' + app.workspaceName])
      await local.getByRole('button', { name, exact: true }).click();
    await local.getByRole('heading', { name: 'New chat' }).waitFor();
    assert.match(app.output(), /Remote online/);
    for (const mode of modes) {
      assert.equal((await control(mode)).trim(), 'ok');
      const page = await context.newPage();
      page.setDefaultTimeout(35000);
      const paths: string[] = [];
      const attempts: { opened: number; socket: WebSocket }[] = [];
      let encrypted = 0,
        plaintext = false;
      const errors: string[] = [];
      page.on('websocket', (ws) => {
        const path = new URL(ws.url()).searchParams.get('path') ?? 'direct';
        paths.push(path);
        attempts.push({ opened: performance.now(), socket: ws });
        const measure = ({ payload }: { payload: string | Buffer }) => {
          if (typeof payload !== 'string') encrypted += payload.length;
          if (
            payload.includes('hello https') ||
            payload.includes(medium.slice(0, 48)) ||
            payload.includes(large.slice(0, 48))
          )
            plaintext = true;
        };
        ws.on('framesent', measure).on('framereceived', measure);
      });
      page.on('pageerror', (e) => errors.push(e.name));
      await page.goto(origin + '/account');
      const start = Date.now();
      await page.getByRole('link', { name: 'Open', exact: true }).click();
      const message = page.getByRole('textbox', { name: 'Message' });
      await message.waitFor();
      const ready = Date.now();
      const current = () => page.evaluate(() => window.__TERM2_REMOTE_STATE__?.path);
      const active = await current();
      const boot = await counters();
      console.log('Connection', JSON.stringify({ mode, active, paths, ms: ready - start, encrypted, boot }));
      assert.equal(active, mode === 'direct' ? 'direct' : mode === 'https' ? 'websocket' : 'turn');
      const order = ['direct', 'turn', 'websocket'];
      const winner = order.indexOf(active);
      assert.deepEqual(paths, order.slice(0, paths.length));
      assert.equal(paths[winner], active);
      // At ordinary latency a healthy path should need no speculative start.
      // At high latency a winner may outlive its head start. In that case
      // require a real delay and cancellation of every losing attachment.
      if (hopMs <= 7) assert.equal(paths.length, winner + 1);
      if (attempts.length > winner + 1)
        assert.ok(attempts[winner + 1].opened - attempts[winner].opened >= 2200);
      if (mode === 'https') {
        const budget = hopMs <= 30 ? 8000 : 10500;
        assert.ok(attempts[2].opened - attempts[0].opened < budget);
      }
      for (const [i, { socket }] of attempts.entries()) {
        if (i !== winner && !socket.isClosed()) await socket.waitForEvent('close', { timeout: 5000 });
      }
      assert.ok(!attempts[winner].socket.isClosed());
      assert.ok(boot.httpsIn > 0 && boot.httpsOut > 0);
      if (mode === 'direct' || mode === 'symmetric') assert.ok(boot.peer > 0 && boot.udpIn > 0);
      if (mode === 'tcp') {
        assert.ok(boot.tcpIn > 0 && !boot.udpIn);
        if (process.env.TERM2_TEST_TURN_OPEN) assert.ok(boot.openUdp > 0 || boot.openTcp > 0);
      }
      if (mode === 'https') assert.ok(boot.filtered > 0 && !boot.tcpIn && !boot.udpIn);
      const before = encrypted;
      async function chat(prompt: string, reply: string) {
        await message.fill(prompt);
        await page.getByRole('button', { name: 'Send message' }).click();
        const result = page.getByText(reply.slice(-48)).last();
        await result.waitFor();
        const complete = await page.evaluate((value) => document.body.textContent?.includes(value), reply);
        assert.ok(complete, 'Complete ' + reply.length + '-byte reply must reach the page');
        assert.equal(app.model.turn(prompt).length, 1);
      }
      await chat('hello ' + mode, 'Verified ' + mode);
      if (mode !== 'https') assert.equal(encrypted, before);
      const usage = await counters();
      console.log(
        'Chat',
        JSON.stringify({ mode, ms: Date.now() - ready, encrypted: encrypted - before, usage })
      );
      if (mode === 'https') {
        assert.ok(encrypted > before);
        const computer = page.getByRole('button', { name: 'laptop · Connected' });
        await computer.focus();
        await page.keyboard.press('Enter');
        const label = page.getByText('Encrypted WebSocket relay', { exact: true });
        await label.waitFor();
        assert.ok(
          await label.evaluate(
            (el) => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= window.innerWidth
          )
        );
        if (process.env.TERM2_TEST_MENU_SHOT)
          await page.screenshot({ path: process.env.TERM2_TEST_MENU_SHOT });
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => document.activeElement?.textContent?.includes('laptop'));
        // Include the final snapshot, acknowledgments and the one-second
        // session list batch before charging the next turn.
        const settle = async () => {
          let quiet = 0;
          for (let i = 0; i < 24; i++) {
            const last = encrypted;
            await page.waitForTimeout(350);
            quiet = encrypted === last ? quiet + 1 : 0;
            if (quiet >= 3) return;
          }
          throw Error('Relay stayed busy');
        };
        await settle();
        const cost: Record<string, number> = { open: before, create: encrypted - before };
        const packets: Record<string, { input: number; output: number }> = {};
        await counters();
        for (const [prompt, reply] of [
          ['eight kib', medium],
          ['short again', 'Small response'],
          ['sixty four kib', large],
        ]) {
          const previous = encrypted;
          await chat(prompt, reply);
          await settle();
          cost[prompt] = encrypted - previous;
          const traffic = await counters();
          assert.ok(!traffic.peer && !traffic.tcpIn && !traffic.udpIn);
          packets[prompt] = { input: traffic.httpsIn, output: traffic.httpsOut };
        }
        console.log('Traffic', JSON.stringify({ cost, packets }));
        assert.ok(cost.open <= 10 * 1024);
        assert.ok(cost['eight kib'] <= 15 * 1024);
        assert.ok(cost['short again'] <= 5 * 1024);
        assert.ok(cost['sixty four kib'] <= 80 * 1024);
        assert.equal(plaintext, false);
        async function upgrade(scheduled: boolean) {
          await counters();
          const idle = Date.now(),
            startBytes = encrypted;
          if (scheduled) {
            // Isolate steady-state traffic from the later direct probe.
            await page.waitForTimeout(40000);
            assert.equal(await current(), 'websocket');
            const usage = await counters();
            console.log(
              'Idle',
              JSON.stringify({ ms: Date.now() - idle, bytes: encrypted - startBytes, usage })
            );
            assert.ok(encrypted > startBytes && encrypted - startBytes <= 768);
          }
          assert.equal((await control('direct')).trim(), 'ok');
          if (!scheduled) await page.evaluate(() => window.dispatchEvent(new Event('online')));
          await page.waitForFunction(() => window.__TERM2_REMOTE_STATE__?.path === 'direct', null, {
            timeout: scheduled ? 50000 : 15000,
          });
          const elapsed = Date.now() - idle;
          console.log(
            'Upgrade',
            JSON.stringify({
              scheduled,
              ms: elapsed,
              idleBytes: encrypted - startBytes,
              usage: await counters(),
            })
          );
          if (scheduled) {
            assert.ok(elapsed > 40000, 'Expected scheduled retry');
            // Allow for tick alignment when less than a full minute has elapsed.
            assert.ok(encrypted - startBytes <= 1024 * Math.ceil(elapsed / 60000));
          }
        }
        await upgrade(false);
        await page.getByText(large.slice(-48)).last().waitFor();
        const recovered = encrypted;
        await chat('back online', 'Direct works again');
        assert.equal(encrypted, recovered);
        assert.equal(app.model.turn('hello https').length, 1);
        assert.ok((await counters()).peer > 0);
        // Lose an established direct link after the host has committed a POST.
        // A new snapshot is committed offline. The browser must discard any stale prefix.
        await message.fill('moving networks');
        await page.getByRole('button', { name: 'Send message' }).click();
        const admission = await Promise.race([
          app.model.held('changing').then(() => true),
          page.waitForTimeout(35000).then(() => false),
        ]);
        assert.ok(admission, 'The workstation did not admit the turn before the network change');
        assert.equal((await control('https')).trim(), 'ok');
        const changed = Date.now();
        app.model.release('changing');
        await page.waitForFunction(() => window.__TERM2_REMOTE_STATE__?.path === 'websocket', null, {
          timeout: 65000,
        });
        console.log('Recovery', JSON.stringify({ ms: Date.now() - changed, paths }));
        await page.getByText('Moving completed', { exact: true }).waitFor();
        await page.getByText(large.slice(-48)).last().waitFor();
        await chat('on the relay', 'Still here');
        assert.equal(app.model.turn('moving networks').length, 1);
        // The large replies can consume the first scheduled probe on a
        // high-latency connection. Measure idle on the fresh relay instead.
        if (soak) await settle();
        await upgrade(soak);
        await page.getByText('Still here', { exact: true }).waitFor();
      } else {
        if (mode === 'symmetric' && long) {
          // Keep the selected pair alive through allocation refresh and the
          // ten-minute REST credential deadline. No synthetic online event.
          await page.waitForTimeout(630000);
          const idle = await counters();
          await chat('after expiry', 'Session is still live');
          assert.equal(await current(), 'turn');
          assert.ok(paths.filter((p) => p === 'direct').length > 1);
          assert.equal(paths.filter((p) => p === 'turn').length, 1);
          const after = await counters();
          console.log('TURN soak', JSON.stringify({ paths, ms: Date.now() - ready, idle, after }));
          assert.ok(after.udpIn && after.udpOut);
        }
        assert.equal(encrypted, 0);
        assert.ok(usage[mode === 'direct' ? 'peer' : mode === 'tcp' ? 'tcpIn' : 'udpIn'] > 0);
      }
      assert.equal(plaintext, false);
      assert.deepEqual(errors, []);
      await page.close();
    }
  }
);

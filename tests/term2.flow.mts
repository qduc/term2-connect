// Opt-in: uses the sibling checkout's built web app, disposable home and scripted model.
import '../../term2/tests/helpers/isolate-test-env.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { launchWebApp } from '../../term2/tests/web-client/browser/launch.ts';

test('local control via real web UI and isolated daemon', { timeout: 80000 }, async (t) => {
  const app = await launchWebApp({
    scripts: {
      'check remote': [{ text: 'Remote confirmed' }],
      'while away': [{ text: 'In progress', hold: 'detached', afterHoldText: ' and completed offline' }],
      'please stop': [{ text: 'Running', hold: 'stop-me' }],
      'request approval': [
        {
          call: {
            tool: 'shell',
            args: { command: 'echo approved-by-flow', sandbox: 'unsandboxed', description: 'Print a line' },
          },
        },
        { text: 'Decision received' },
      ],
    },
  });
  const directory = mkdtempSync(join(tmpdir(), 't2connect-'));
  const env = { ...process.env, TERM2_CONNECT_DIR: directory, TERM2_CLIENT_DIR: join(directory, 'client') };
  const input = async (data: string, ...args: string[]) => {
    const child = promisify(execFile)(process.execPath, ['src/cli.ts', ...args], { env, timeout: 9000 });
    child.child.stdin!.end(data);
    return JSON.parse((await child).stdout);
  };
  const cli = async (...args: string[]) =>
    JSON.parse(
      (await promisify(execFile)(process.execPath, ['src/cli.ts', ...args], { env, timeout: 8000 })).stdout
    );
  function service(port = '0') {
    const proc = spawn(process.execPath, ['src/cli.ts', 'serve', port], {
      env,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const exit = once(proc, 'exit');
    return { proc, exit, ready: Promise.race([once(proc.stdout, 'data'), exit]) };
  }
  const nat = !!process.env.TERM2_TEST_BROWSER_NETNS;
  const secret = join(directory, 'link.key'),
    bundle = join(directory, 'ui.json');
  function edgeServer() {
    const proc = spawn('nsenter', ['-t', '1', '-n', process.execPath, 'src/edge.ts'], {
      env: { PATH: process.env.PATH, CONNECT_TOKEN_FILE: secret, CONNECT_UI: bundle, PORT: '8790' },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const exit = once(proc, 'exit');
    return { proc, exit, ready: Promise.race([once(proc.stdout, 'data'), exit]) };
  }
  let edge;
  if (nat) {
    writeFileSync(secret, randomBytes(32).toString('base64url'), { mode: 0o600 });
    await promisify(execFile)(process.execPath, ['src/export-ui.ts', bundle], { env, timeout: 15000 });
    edge = edgeServer();
    await edge.ready;
    Object.assign(env, { CONNECT_EDGE: 'http://127.0.0.1:8790', CONNECT_TOKEN_FILE: secret });
  }
  let instance = service(nat ? '8788' : '0');
  const browser = await chromium.launch();
  const remote = nat
    ? await chromium.launch({
        executablePath: join(process.cwd(), 'tests/net-browser.sh'),
        env: { ...process.env, TERM2_TEST_CHROMIUM: chromium.executablePath() },
      })
    : browser;
  t.after(async () => {
    app.model.release('detached');
    app.model.release('stop-me');
    if (nat) await remote.close();
    await browser.close();
    instance.proc.kill();
    await instance.exit;
    if (edge) {
      edge.proc.kill();
      await edge.exit;
    }
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  });
  await instance.ready;
  const started = await cli('status');
  if (nat) assert.equal(started.online, true);
  const clientURL = started.edge ?? started.url;
  const page = await remote.newPage(
    nat ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : {}
  );
  page.setDefaultTimeout(6000);
  page.on('pageerror', (e) => console.error(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') console.error(m.text().slice(0, 160));
  });
  try {
    // Establish a project locally: remote access cannot add a new filesystem root.
    const owner = await browser.newPage();
    owner.setDefaultTimeout(6000);
    await owner.goto(app.origin);
    await owner.getByRole('button', { name: 'Add folder', exact: true }).click();
    await owner.getByRole('button', { name: 'Open ' + app.workspaceName, exact: true }).click();
    await owner.getByRole('button', { name: 'Add ' + app.workspaceName, exact: true }).click();
    await owner.getByRole('heading', { name: 'New chat' }).waitFor();
    await owner.close();
    if (nat) await assert.rejects(page.goto(app.origin), /ERR_CONNECTION_REFUSED/);
    const grant = await cli('enable', 'demo', app.origin);
    assert.equal((await cli('doctor'))[0].reachable, true);
    const bypass: string[] = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.startsWith('/api/')) bypass.push(request.url());
    });
    await page.goto(grant.url);
    await page.fill('#code', grant.code);
    await page.click('button:has-text("Pair")');
    await page.waitForURL(clientURL + '/');
    await page
      .getByRole('button', { name: nat ? 'In ' + app.workspaceName : app.workspaceName, exact: true })
      .first()
      .waitFor();
    const replay = await remote.newPage();
    await replay.goto(grant.url);
    await replay.fill('#code', grant.code);
    await replay.click('button:has-text("Pair")');
    await replay.getByText(/Could not pair/).waitFor({ timeout: 3000 });
    await replay.close();
    const send = async (text: string) => {
      await page.getByRole('textbox', { name: 'Message' }).fill(text);
      await page.getByRole('button', { name: 'Send message' }).click();
    };
    await send('check remote');
    await page.getByText('Remote confirmed', { exact: true }).waitFor();
    await send('request approval');
    const approval = page.getByRole('region', { name: 'Run this command?' });
    await approval.waitFor();
    const terminalGrant = await cli('pair', 'demo');
    const terminal = await input(JSON.stringify(terminalGrant), 'login');
    assert.equal((await cli('machines'))[0].id, terminal.id);
    const { sessions } = await cli('sessions', 'demo');
    assert.equal(sessions[0].status, 'awaiting_interaction');
    await page.goto(clientURL + '/connect');
    await page.getByRole('button', { name: 'Check activity' }).click();
    await page.getByRole('button', { name: /Needs you/ }).click();
    await approval.waitFor();
    // Drain the coordinator including the native peer; pending work belongs to the daemon.
    if (edge) {
      const reconnected = once(instance.proc.stdout, 'data', { signal: AbortSignal.timeout(10000) });
      edge.proc.kill();
      await edge.exit;
      edge = edgeServer();
      await edge.ready;
      await reconnected;
      assert.equal((await cli('status')).online, true);
    } else {
      await cli('stop');
      assert.equal((await instance.exit)[0], 0);
      instance = service(new URL(started.url).port);
      await instance.ready;
    }
    await page.reload();
    await approval.getByRole('button', { name: 'Run unsandboxed once' }).click();
    await page.getByText('Decision received', { exact: true }).waitFor();
    assert.equal(app.model.turn('check remote').length, 1);
    assert.equal(app.model.turn('request approval').length, 2);
    assert.match(String(app.model.turn('request approval')[1].messages.at(-1)?.content), /approved-by-flow/);
    assert.deepEqual(app.model.unscripted(), []);
    const denied = await page.evaluate(async (session) => {
      const request = (window as Window & { __TERM2_TRANSPORT__: (r: Request) => Promise<Response> })
        .__TERM2_TRANSPORT__;
      return Promise.all(
        [
          new Request('/api/term2/settings', { method: 'PUT', body: '{}' }),
          new Request('/api/term2/credentials/not-real', { method: 'DELETE' }),
          new Request('/api/term2/sessions/' + session + '/config?format=agent-wire-v2', {
            method: 'POST',
            body: JSON.stringify({ approvalMode: 'unattended' }),
          }),
          new Request('/api/agent/sessions/' + session + '/commands', { method: 'POST', body: '{}' }),
          new Request('/api/term2/workspace/candidates/browse', { method: 'POST', body: '{}' }),
        ].map(request)
      ).then((responses) => responses.map((r) => r.status));
    }, sessions[0].id);
    assert.deepEqual(denied, [403, 403, 403, 403, 403]);
    assert.deepEqual(bypass, []);
    const [{ devices }] = await cli('devices');
    assert.equal(devices.length, 2);
    await cli('revoke', 'demo', devices[0].id);
    await page
      .getByText(/Access removed|Disconnected/)
      .first()
      .waitFor();
    assert.deepEqual((await cli('status')).connections, []);
    assert.equal((await cli('sessions', 'demo')).sessions[0].status, 'idle');
    const workspace = (await cli('workspaces', 'demo')).workspaces[0];
    const { session: newSession } = await cli('create', 'demo', workspace.workspaceId);
    await input('while away', 'send', 'demo', newSession.id);
    await app.model.held('detached');
    assert.equal(
      (await cli('sessions', 'demo')).sessions.find((s: { id: string }) => s.id === newSession.id).status,
      'running'
    );
    app.model.release('detached');
    const local = await browser.newPage();
    await local.goto(app.origin + '/?agentSession=' + newSession.id);
    await local.getByText('In progress and completed offline', { exact: true }).waitFor({ timeout: 5000 });
    assert.equal(app.model.turn('while away').length, 1);
    const receipt = await input('please stop', 'send', 'demo', newSession.id);
    await app.model.held('stop-me');
    const watching = spawn(process.execPath, ['src/cli.ts', 'watch', 'demo', newSession.id], {
      env,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const watchExit = once(watching, 'exit');
    try {
      const stream = createInterface({ input: watching.stdout, signal: AbortSignal.timeout(6000) });
      let received = false;
      for await (const line of stream) {
        if (JSON.parse(line).startsWith('data:')) {
          received = true;
          break;
        }
      }
      assert.ok(received, 'watch must receive a data frame, not just the connection comment');
      const abort = await cli('abort', 'demo', newSession.id, receipt.turnId);
      assert.equal(abort.accepted, true);
    } finally {
      watching.kill();
      await watchExit;
      app.model.release('stop-me');
    }
    await cli('disable', 'demo');
    assert.deepEqual(await cli('devices'), []);
    await assert.rejects(cli('sessions', 'demo'), /Connection closed/);
    await cli('stop');
    assert.equal((await instance.exit)[0], 0);
  } catch (e) {
    console.error((await page.locator('body').ariaSnapshot()).slice(-2000));
    throw e;
  }
});

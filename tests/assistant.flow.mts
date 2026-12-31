import '../../term2/tests/helpers/isolate-test-env.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import {
  createWorld,
  removeWorld,
  startLoopbackProvider,
  writeWorldSettings,
} from '../../term2/tests/helpers/loopback-chat-world.ts';
import { platform } from '../src/platform.ts';
import { ownerCode } from '../src/owner.ts';

test(
  'a remote phone retains Assistant updates and work details without private text after reload',
  { timeout: 60000 },
  async (t) => {
    const world = createWorld('t2desk');
    const provider = await startLoopbackProvider({
      turns: [
        {
          reasoning: 'private reasoning fixture',
          call: { tool: 'tell_user', args: { message: 'Checking projects' } },
        },
        { call: { tool: 'read_file', args: { path: 'NOTES.md' } } },
        { call: { tool: 'tell_user', args: { message: 'Projects checked' } } },
        { text: 'private working text' },
      ],
    });
    writeWorldSettings(world, provider.baseUrl);
    const cli = resolve('../term2/dist/cli.js');
    const run = promisify(execFile);
    const opts = { cwd: world.workspace, env: world.env, timeout: 15000 };
    const directory = join(world.root, 'edge');
    const bundle = join(world.root, 'ui.json');
    const origin = 'http://127.0.0.1:18898';
    await run(process.execPath, ['src/export-ui.ts', bundle]);
    const edge = await platform({ directory, bundle, origin, port: 18898 });
    const browser = await chromium.launch();
    let host: ReturnType<typeof spawn> | undefined;
    t.after(async () => {
      if (host && host.exitCode === null && !host.signalCode) {
        host.kill('SIGTERM');
        await once(host, 'close');
      }
      await browser.close();
      await edge.close();
      await provider.close();
      removeWorld(world);
    });
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
    page.setDefaultTimeout(15000);
    await page.goto(origin + '/account');
    await page.getByLabel('One-time owner code').fill(ownerCode(directory));
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.locator('#device-code').waitFor();
    const home = await run(process.execPath, [cli, 'assistant', '--home'], opts);
    // Enroll the desk against the isolated coordinator, never the public account service.
    const login = run(
      process.execPath,
      [
        cli,
        '--login-connect',
        '--desk',
        join(home.stdout.trim(), 'desk'),
        '--origin',
        origin,
        '--name',
        'assistant',
      ],
      opts
    );
    const [message] = await once(login.child.stdout!, 'data');
    const code = message.toString().match(/enter code (\w+)/)?.[1];
    assert.ok(code);
    await page.locator('#device-code').fill(code);
    await page.getByText('Preview', { exact: true }).click();
    await page.getByText('Computer: assistant').waitFor();
    await page.locator('#confirm-trust').click();
    await login;
    host = spawn(process.execPath, [cli, 'assistant', '--remote', '--port', '0'], {
      cwd: world.workspace,
      env: world.env,
      stdio: 'ignore',
    });
    await page.getByRole('link', { name: 'Open' }).click();
    await page.getByRole('textbox', { name: 'Message' }).waitFor();
    await page.getByRole('heading', { name: 'Assistant', exact: true }).waitFor();
    await page.getByRole('textbox', { name: 'Message' }).fill('Check projects');
    await page.getByRole('button', { name: 'Send message' }).click();
    const check = async () => {
      await page.getByText('Projects checked', { exact: true }).waitFor();
      await page.getByText('Checking projects', { exact: true }).waitFor();
      assert.doesNotMatch(
        await page.locator('body').innerText(),
        /private reasoning fixture|private working text/
      );
    };
    await check();
    assert.equal(provider.requests().length, 4);
    await page.reload();
    await check();
    await page.getByRole('button', { name: 'Open work activity' }).click();
    await page.getByRole('button', { name: 'View activity' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: /read_file/ }).waitFor();
    assert.doesNotMatch(await dialog.innerText(), /tell_user/);
  }
);

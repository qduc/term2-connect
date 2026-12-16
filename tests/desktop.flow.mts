import '../../term2/tests/helpers/isolate-test-env.ts';
import { createWorld, removeWorld } from '../../term2/tests/helpers/loopback-chat-world.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { platform } from '../src/platform.ts';
import { ownerCode } from '../src/owner.ts';

// Give the packaged CLI an actual terminal. Only replace the desktop's URL
// dispatcher: Chromium follows its exact argument in a fresh browser profile.
const terminal = `
import os, pty, subprocess, sys, signal
master, slave = pty.openpty()
p = subprocess.Popen(sys.argv[2:], stdin=slave, stdout=slave, stderr=slave)
os.close(slave)
signal.signal(signal.SIGTERM, lambda *_: p.terminate())
output = b''
answered = False
while True:
    try: chunk = os.read(master, 4096)
    except OSError: break
    if not chunk: break
    output += chunk
    if b'[y/N]' in output and not answered:
        answered = True
        os.write(master, sys.argv[1].encode() + b'\\n')
    sys.stdout.buffer.write(chunk)
    sys.stdout.buffer.flush()
sys.exit(p.wait())
`;

for (const answer of ['', 'yes']) {
  test(
    `desktop --server: ${answer || 'default local'}`,
    { skip: process.platform !== 'linux', timeout: 40000 },
    async (t) => {
      const world = createWorld('t2desktop');
      const directory = join(world.root, 'edge');
      const bundle = join(world.root, 'ui.json');
      const origin = 'http://127.0.0.1:18895';
      const urlFile = join(world.home, 'opened');
      const machineFile = join(world.env.TERM2_CONFIG_DIR!, 'connect/machine.json');
      execFileSync(process.execPath, ['src/export-ui.ts', bundle]);
      const edge = await platform({ origin, port: 18895, directory, bundle });
      writeFileSync(
        join(world.home, 'xdg-open'),
        `#!/usr/bin/env python3\nimport sys, os\nwith open(os.path.join(os.environ['HOME'], 'opened'), 'x') as f: f.write(sys.argv[1])\n`,
        { mode: 0o700 }
      );
      const child = spawn(
        'python3',
        [
          '-c',
          terminal,
          answer,
          process.execPath,
          resolve('../term2/dist/cli.js'),
          '--server',
          '--port',
          '0',
          '--name',
          'desktop',
          '--origin',
          origin,
        ],
        {
          cwd: world.workspace,
          env: {
            ...world.env,
            PATH: world.home + ':' + process.env.PATH,
            DISPLAY: ':fixture',
            SSH_TTY: '',
            SSH_CONNECTION: '',
          },
          stdio: ['ignore', 'pipe', 'inherit'],
        }
      );
      const exited = once(child, 'exit');
      let output = '';
      child.stdout.on('data', (bytes) => (output += bytes));
      t.after(async () => {
        child.kill();
        await exited;
        await edge.close();
        removeWorld(world);
      });
      async function until(predicate: () => boolean) {
        const signal = AbortSignal.timeout(13000);
        while (!predicate()) {
          assert.equal(child.exitCode, null);
          await delay(25, undefined, { signal });
        }
      }
      await until(() => output.includes('[y/N]'));
      if (!answer) {
        await until(() => output.includes('Local only'));
        assert.ok(!existsSync(urlFile) && !existsSync(machineFile));
        return;
      }
      await until(() => existsSync(urlFile) && readFileSync(urlFile, 'utf8').length > 0);
      const url = readFileSync(urlFile, 'utf8');
      const code = output.match(/enter code (\w+)/)?.[1];
      assert.ok(code && url === origin + '/account#activate=' + code);
      const browser = await chromium.launch();
      t.after(() => browser.close());
      const page = await browser.newPage();
      page.setDefaultTimeout(9000);
      await page.goto(url);
      await page.getByLabel('One-time owner code').fill(ownerCode(directory));
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await page.getByText('Computer: desktop').waitFor();
      await page.getByText('Code: ' + code).waitFor();
      assert.ok(!existsSync(machineFile));
      await page.getByText('Confirm trust').click();
      await until(() => output.includes('Remote online'));
      assert.ok(existsSync(machineFile));
      await page.getByRole('link', { name: 'Open' }).click();
      // The URL changes before the external bootstrap finishes on a network origin.
      await page.waitForFunction(() => typeof window.__TERM2_TRANSPORT__ === 'function');
      const status = await page.evaluate(async () => {
        const send = (window as Window & { __TERM2_TRANSPORT__: (r: Request) => Promise<Response> })
          .__TERM2_TRANSPORT__;
        return (await send(new Request('/api/agent/workspaces'))).status;
      });
      assert.equal(status, 200);
    }
  );
}

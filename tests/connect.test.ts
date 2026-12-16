import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';
import { listen } from '../src/signaling.ts';
import WebSocket from 'ws';

function join(url: string, key: string) {
  const socket = new WebSocket(url.replace('http:', 'ws:') + '/signal');
  socket.once('open', () => socket.send(JSON.stringify({ type: 'join', key })));
  return socket;
}

test(
  'wrong key, wrong role, duplicate and expired joins do not claim a pairing',
  { timeout: 5000 },
  async (t) => {
    const server = await listen(0, 1000);
    t.after(() => server.close());
    for (const key of ['incorrect', server.hostKey])
      assert.equal((await once(join(server.url, key), 'close'))[0], 4003);
    const client = join(server.url, server.browserKey);
    const closed = once(client, 'close');
    await once(client, 'open');
    assert.equal((await once(join(server.url, server.browserKey), 'close'))[0], 4003);
    assert.equal((await closed)[0], 4001);
    assert.equal((await once(join(server.url, server.browserKey), 'close'))[0], 4003);
  }
);

test(
  'real browser and a separate Node peer negotiate, echo directly, and cannot reuse keys',
  { timeout: 30000 },
  async (t) => {
    const hostNamespace = process.env.PROBE_HOST_NETNS;
    const server = await listen(hostNamespace ? 8787 : 0);
    t.after(() => server.close());
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    const frames: string[] = [];
    page.on('websocket', (socket) => {
      const record = ({ payload }: { payload: string | Buffer }) => {
        const msg = JSON.parse(String(payload));
        frames.push(msg.type);
      };
      socket.on('framesent', record);
      socket.on('framereceived', record);
    });
    await page.goto(server.url);
    const command = hostNamespace
      ? ['nsenter', '-t', hostNamespace, '-n', process.execPath]
      : [process.execPath];
    const child = spawn(command[0], [...command.slice(1), 'src/peer.ts'], {
      stdio: 'inherit',
      env: { ...process.env, HOST_KEY: server.hostKey, CONNECT_URL: server.url, STUN_URL: '' },
    });
    t.after(() => {
      if (child.exitCode === null) child.kill();
    });
    const exit = once(child, 'exit');
    await page.fill('input', server.browserKey);
    await page.click('button');
    await page
      .waitForFunction(
        () => document.querySelector('output')?.value.startsWith('Direct echo verified'),
        null,
        { timeout: 7000 }
      )
      .catch(async (err) => {
        console.log(await page.locator('output').innerText());
        throw err;
      });
    console.log(await page.locator('output').innerText());
    assert.equal((await exit)[0], 0);
    assert.deepEqual(frames, ['join', 'offer', 'answer']);
    assert.equal((await once(join(server.url, server.browserKey), 'close'))[0], 4003);
  }
);

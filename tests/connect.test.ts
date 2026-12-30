import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';
import { listen } from '../src/signaling.ts';
import WebSocket from 'ws';
import { byteChannel, LABEL } from '../src/channel.js';
import rtc from '@roamhq/wrtc';
import { permit, type RequestFrame } from '../src/routes.ts';

test('web history deletion allows only an empty POST to one session', () => {
  const path = '/api/agent/sessions/conv_example/delete';
  const request: RequestFrame = { type: 'request', id: 1, path, method: 'POST', body: '{}' };
  assert.equal(permit(request), true);
  for (const method of ['DELETE', 'GET', 'PUT']) assert.equal(permit({ ...request, method }), false);
  for (const body of ['{"force":true}', '[]', 'null', '']) assert.equal(permit({ ...request, body }), false);
  for (const suffix of ['?force=true', '/all'])
    assert.equal(permit({ ...request, path: path + suffix }), false);
});

test(
  'a stalled receiver bounds the window; disconnect rejects the outstanding send',
  { timeout: 8000 },
  async (t) => {
    const a = new rtc.RTCPeerConnection({ iceServers: [] });
    const b = new rtc.RTCPeerConnection({ iceServers: [] });
    t.after(() => {
      a.close();
      b.close();
    });
    const raw = a.createDataChannel(LABEL);
    const stream = byteChannel(raw, () => {});
    const opened = new Promise<void>((r) => (raw.onopen = () => r()));
    const gotChannel = new Promise<RTCDataChannel>((r) => (b.ondatachannel = (e) => r(e.channel)));
    async function describe(pc: RTCPeerConnection, description: RTCSessionDescriptionInit) {
      const gathered = new Promise<void>(
        (resolve) =>
          (pc.onicecandidate = (e) => {
            if (!e.candidate) resolve();
          })
      );
      await pc.setLocalDescription(description);
      await gathered;
      return pc.localDescription!;
    }
    await b.setRemoteDescription(await describe(a, await a.createOffer()));
    await a.setRemoteDescription(await describe(b, await b.createAnswer()));
    const sink = await gotChannel;
    await opened;
    const lengths: number[] = [];
    const full = new Promise<void>(
      (resolve) =>
        (sink.onmessage = (e) => {
          lengths.push(e.data.byteLength);
          if (lengths.length === 8) resolve();
        })
    );
    const pending = assert.rejects(stream.send(new Uint8Array(1024 * 1024)), /closed/);
    await assert.rejects(stream.send(new Uint8Array(1)), /pending/);
    await full;
    // SCTP delivers this marker after all queued frames; deliberately withhold ACKs.
    const barrier = new Promise<void>(
      (resolve) =>
        (sink.onmessage = (e) => {
          if (e.data === 'barrier') resolve();
          else lengths.push(e.data.byteLength);
        })
    );
    raw.send('barrier');
    await barrier;
    assert.deepEqual(lengths, Array(8).fill(16384 + 12));
    sink.close();
    await pending;
  }
);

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
    await page.goto(server.url + '/#large');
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
        { timeout: 20000 }
      )
      .catch(async (err) => {
        console.log(await page.locator('output').innerText());
        throw err;
      });
    console.log(await page.locator('output').innerText());
    assert.match(await page.locator('output').innerText(), /10485797 bytes/);
    assert.equal((await exit)[0], 0);
    assert.deepEqual(frames, ['join', 'offer', 'answer']);
    assert.equal((await once(join(server.url, server.browserKey), 'close'))[0], 4003);
  }
);

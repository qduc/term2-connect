import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { chromium } from 'playwright';
import { turnIssuer } from '../src/turn.ts';

test(
  'TURN configuration issues browser-compatible, expiring REST credentials',
  { timeout: 10000 },
  async (t) => {
    const secret = randomBytes(24).toString('base64');
    const urls = [
      'turn:127.0.0.1:3478?transport=udp',
      'turn:[::1]:3478?transport=tcp',
      'turns:relay.example.org:443?transport=tcp',
    ];
    assert.equal(turnIssuer(undefined, undefined), undefined);
    assert.throws(() => turnIssuer(undefined, secret), /Invalid TURN/);
    for (const key of [undefined, '', secret.slice(1)]) {
      assert.throws(() => turnIssuer(urls[0], key), /Invalid TURN/);
    }
    for (const malformed of [
      '',
      'stun:example.org:3478',
      'turns:example.org:443?transport=udp',
      'turn:example.org:3478',
      'turn:example.org?transport=udp',
      'turn:example.org:3478?transport=tcp&extra=value',
      ...['user@example.org', 'example.org/path', 'example..org', '[:::]', '127.0.0.256'].map(
        (host) => 'turn:' + host + ':3478?transport=udp'
      ),
      ...[0, 65536].map((port) => 'turn:localhost:' + port + '?transport=tcp'),
    ]) {
      assert.throws(() => turnIssuer(urls[0] + ',' + malformed, secret), /Invalid TURN/);
    }

    const issue = turnIssuer(urls.join(', '), secret)!;
    const start = Math.floor(Date.now() / 1000);
    const config = issue();
    const end = Math.floor(Date.now() / 1000);
    const [expiry, identity] = config.username.split(':');
    assert.ok(Number(expiry) >= start + 600 && Number(expiry) <= end + 600);
    assert.ok(identity && identity !== issue().username.split(':')[1]);
    const key = await crypto.subtle.importKey(
      'raw',
      Buffer.from(secret),
      { name: 'HMAC', hash: 'SHA-1' },
      false,
      ['verify']
    );
    assert.ok(
      await crypto.subtle.verify(
        'HMAC',
        key,
        Buffer.from(config.credential, 'base64'),
        Buffer.from(config.username)
      )
    );

    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    // Parse without gathering candidates or contacting any configured endpoint.
    const parsed = await page.evaluate((server) => {
      const pc = new RTCPeerConnection({ iceServers: [server] });
      const endpoints = pc.getConfiguration().iceServers?.[0].urls;
      pc.close();
      return endpoints;
    }, config);
    assert.deepEqual(parsed, urls);
  }
);

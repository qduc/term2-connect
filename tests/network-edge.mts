// Spawned in the disconnected WAN namespace only. Real TLS terminates at a
// byte-forwarding proxy in front of the same account platform used in production.
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { createServer } from 'node:tls';
import { platform } from '../src/platform.ts';

const root = process.env.TERM2_TEST_LAB!;
const secret = randomBytes(32).toString('hex');
const turn = spawn(join(root, 'turn'), [], {
  env: { LAB_SECRET: secret, LAB_NETNS: '1' },
  stdio: ['pipe', 'pipe', 'inherit'],
});
await Promise.race([
  once(turn.stdout!, 'data'),
  once(turn, 'exit').then(() => {
    throw Error('TURN stopped');
  }),
]);
const ip = '203.0.113.10';
const app = await platform({
  directory: root,
  origin: 'https://' + ip,
  port: 18896,
  bundle: join(root, 'ui.json'),
  stun: 'stun:' + ip + ':3478',
  turnUrls: ['udp', 'tcp'].map((p) => 'turn:' + ip + ':3478?transport=' + p).join(','),
  turnSecret: secret,
  relay: true,
});
const tls = createServer(
  { key: readFileSync(join(root, 'key')), cert: readFileSync(join(root, 'cert')) },
  (client) => {
    const upstream = connect(18896, '127.0.0.1');
    const close = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on('error', close).on('close', close);
    upstream.on('error', close).on('close', close);
    client.pipe(upstream).pipe(client);
  }
);
tls.listen(443, ip);
await once(tls, 'listening');
console.log('Ready');
process.stdin.resume().once('end', async () => {
  tls.close();
  turn.stdin!.end();
  await app.close();
});

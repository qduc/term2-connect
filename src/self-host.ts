import { resolve } from 'node:path';
import { homedir } from 'node:os';
import { platform } from './platform.ts';
import { fromEnvironment } from './fallback.ts';
import { ownerCode, resetSessions } from './owner.ts';

process.umask(0o077);
const directory = resolve(process.env.CONNECT_DATA ?? `${homedir()}/.term2-coordinator`);
const command = process.argv[2] ?? 'serve';
if (command === 'owner-code') {
  // Only explicit administrative invocation prints the single-use credential.
  process.stdout.write(ownerCode(directory) + '\n');
} else if (command === 'reset-sessions') {
  resetSessions(directory);
  console.log('All coordinator sessions and unused owner codes revoked.');
} else if (command === 'serve') {
  const port = Number(process.env.PORT ?? 8790);
  const origin = process.env.CONNECT_ORIGIN ?? `http://127.0.0.1:${port}`;
  const app = await platform({
    ...fromEnvironment(),
    directory,
    origin,
    port,
    bind: process.env.BIND,
    stun: process.env.STUN_URL,
    bundle: process.env.CONNECT_UI ?? 'ui.json',
    legacyBundle: process.env.CONNECT_LEGACY_UI,
  });
  console.log(`Self-hosted coordinator ready: ${origin}/account`);
  process.once('SIGINT', app.close);
  process.once('SIGTERM', app.close);
} else throw Error('Expected serve, owner-code or reset-sessions');

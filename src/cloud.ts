import { readFileSync } from 'node:fs';
import { platform } from './platform.ts';
import { fromEnvironment } from './fallback.ts';
function required(key: string) {
  const v = process.env[key];
  if (!v) throw Error('Missing ' + key);
  return v;
}
const read = (name: string) => readFileSync(required(name), 'utf8').trim();
const db = new URL(required('DATABASE_URL'));
db.password = read('DATABASE_PASSWORD_FILE');
const policy = required('GITHUB_IDS');
if (policy !== 'all-github-users' && !/^\s*[1-9]\d*(?:\s*,\s*[1-9]\d*)*\s*$/.test(policy))
  throw Error('Expected comma-separated GitHub IDs or all-github-users');
const app = await platform({
  ...fromEnvironment(),
  databaseUrl: db.href,
  origin: required('CONNECT_ORIGIN'),
  allowedIds: policy === 'all-github-users' ? policy : new Set(policy.split(',').map((id) => id.trim())),
  clientId: required('GITHUB_CLIENT_ID'),
  clientSecret: read('GITHUB_SECRET_FILE'),
  bundle: required('CONNECT_UI'),
  legacyBundle: process.env.CONNECT_LEGACY_UI,
  port: Number(process.env.PORT ?? 8790),
  bind: process.env.BIND,
  stun: process.env.STUN_URL,
});
console.log('Term2 account coordinator ready');
process.once('SIGINT', app.close);
process.once('SIGTERM', app.close);

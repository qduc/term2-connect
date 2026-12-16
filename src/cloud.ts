import { readFileSync } from 'node:fs';
import { platform } from './platform.ts';
function required(key: string) {
  const v = process.env[key];
  if (!v) throw Error('Missing ' + key);
  return v;
}
const read = (name: string) => readFileSync(required(name), 'utf8').trim();
const db = new URL(required('DATABASE_URL'));
db.password = read('DATABASE_PASSWORD_FILE');
const app = await platform({
  databaseUrl: db.href,
  origin: required('CONNECT_ORIGIN'),
  allowedIds: new Set(
    required('GITHUB_IDS')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => /^\d+$/.test(s))
  ),
  clientId: required('GITHUB_CLIENT_ID'),
  clientSecret: read('GITHUB_SECRET_FILE'),
  bundle: required('CONNECT_UI'),
  port: Number(process.env.PORT ?? 8790),
  bind: process.env.BIND,
  stun: process.env.STUN_URL,
});
console.log('Term2 account coordinator ready');
process.once('SIGINT', app.close);
process.once('SIGTERM', app.close);

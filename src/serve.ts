import { writeFileSync, unlinkSync } from 'node:fs';
import { listen } from './signaling.ts';

const server = await listen(Number(process.env.PORT ?? 8787), 300_000, process.env.STUN_URL);
try {
  writeFileSync('.pairing.json', JSON.stringify(server), { flag: 'wx', mode: 0o600 });
} catch (e) {
  await server.close();
  throw e;
}
console.log(`One pairing at ${server.url} for five minutes. Credentials: .pairing.json`);
let stopping = false;
const deadline = setTimeout(stop, 300_000);
async function stop() {
  if (stopping) return;
  stopping = true;
  clearTimeout(deadline);
  unlinkSync('.pairing.json');
  await server.close();
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

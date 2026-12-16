// An independently enrolled terminal client, not a privileged daemon socket tunnel.
import { lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import WebSocket from 'ws';
import { dial, enroll } from './session.js';

function signal(origin) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw Error('Expected local preview URL');
  return () => {
    const ws = new WebSocket(origin.replace('http:', 'ws:') + '/connect/signal', {
      origin,
      handshakeTimeout: 5000,
      maxPayload: 65536,
    });
    ws.on('error', () => ws.terminate());
    return ws;
  };
}
function file(dir, name) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/.test(name) || !name) throw Error('Specify a machine name');
  return join(dir, name + '.json');
}
function read(dir, name) {
  return JSON.parse(readFileSync(file(dir, name), 'utf8'));
}
function print(value) {
  console.log(JSON.stringify(value, null, 2));
}
/** @param {string[]} args */
export async function terminal(args) {
  const [action, name, session, turnId] = args;
  const dir = process.env.TERM2_CLIENT_DIR ?? join(homedir(), '.term2-devices');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid() || st.mode & 0o077)
    throw Error('Private client directory required');
  if (action === 'machines') {
    return print(
      readdirSync(dir)
        .filter((f) => f.endsWith('.json'))
        .map((f) => {
          const { name, id, origin } = read(dir, f.slice(0, -5));
          return { name, id, origin };
        })
    );
  }
  if (action === 'login') {
    if (process.stdin.isTTY) throw Error('Pipe the JSON output of pair into login');
    const { machine, url, code } = JSON.parse(readFileSync(0, 'utf8'));
    const origin = new URL(url).origin;
    const path = file(dir, machine);
    if (lstatSync(path, { throwIfNoEntry: false }))
      throw Error('Already paired. Revoke old grant and forget it first.');
    const d = await enroll(signal(origin), code, true);
    if (d.name !== machine) throw Error('Machine mismatch');
    const key = Buffer.from(await crypto.subtle.exportKey('pkcs8', d.key)).toString('base64');
    writeFileSync(path, JSON.stringify({ ...d, key, origin }), { flag: 'wx', mode: 0o600 });
    return print({ name: d.name, id: d.id });
  }
  if (action === 'forget') {
    unlinkSync(file(dir, name));
    return;
  }
  const d = read(dir, name);
  d.key = await crypto.subtle.importKey(
    'pkcs8',
    Buffer.from(d.key, 'base64'),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );
  const text = action === 'send' ? readFileSync(0, 'utf8') : undefined;
  const { default: rtc } = await import('@roamhq/wrtc');
  const connection = await dial(d, signal(d.origin), rtc.RTCPeerConnection, () => {});
  try {
    const id = encodeURIComponent(session ?? '');
    const routes = {
      sessions: 'sessions?limit=20',
      workspaces: 'workspaces?limit=20',
      create: 'sessions',
      send: `sessions/${id}/messages`,
      abort: `sessions/${id}/abort`,
      watch: `sessions/${id}/events?format=direct-wire-v2&taskText=delta&images=ref`,
    };
    if (!['sessions', 'workspaces'].includes(action) && !session) throw Error('Specify an ID');
    const clientRequestId = crypto.randomUUID();
    if (action === 'abort' && !turnId) throw Error('Specify the turn ID');
    const body =
      action === 'send'
        ? { text, clientRequestId }
        : action === 'create'
          ? { workspaceId: session }
          : action === 'abort'
            ? { turnId, discardQueue: false }
            : undefined;
    const response = await connection.request(
      new Request(d.origin + '/api/agent/' + routes[action], {
        method: body ? 'POST' : 'GET',
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(action === 'watch' ? 3600000 : 30000),
      })
    );
    if (!response.ok) throw Error('Remote request failed: ' + response.status);
    if (action === 'watch') {
      // JSON lines keep terminal control characters escaped, including arbitrary tool output.
      const decoder = new TextDecoder();
      let pending = '';
      for await (const chunk of response.body) {
        const lines = (pending + decoder.decode(chunk, { stream: true })).split('\n');
        pending = lines.pop();
        for (const line of lines) if (line) console.log(JSON.stringify(line));
      }
    } else print(await response.json());
  } finally {
    connection.close();
  }
}

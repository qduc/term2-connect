#!/usr/bin/env node
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { createServer, createConnection } from 'node:net';
import { once } from 'node:events';
import { chmodSync, lstatSync, readFileSync, unlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { local } from './local.ts';
import { uplink, validateLink } from './uplink.ts';

const dir = resolve(process.env.TERM2_CONNECT_DIR ?? `${homedir()}/.term2-connect`);
const path = resolve(dir, 'control.sock');
const linkFile = resolve(dir, 'uplink.json');
const args = process.argv.slice(2);
const help = `term2-connect (local preview)
  serve [PORT]                 run loopback service (default 8788)
  link ORIGIN                  save coordinator URL and token (stdin) for subsequent launches
  install-units [DIRECTORY]    write Linux user units; does not start or enable them
  enable NAME WEB_ORIGIN       register a trusted running Term2 web UI and issue a key
  pair NAME                    issue a five-minute device key
  status | devices | doctor    show hosts, grants and connector health
  revoke NAME DEVICE_ID        disconnect and forget one device
  disable NAME                 remove host and disconnect its clients
  stop                         stop service, preserving registrations
Client (separate device identity):
  pair NAME | term2-connect login      register this terminal
  machines | forget NAME               list or drop local keys
  sessions NAME | workspaces NAME      inspect the host
  create NAME WORKSPACE_ID             create a conversation
  send NAME SESSION_ID                 read the prompt from stdin
  watch NAME SESSION_ID                follow raw escaped SSE (up to 1 hour)
  abort NAME SESSION_ID TURN_ID        interrupt work`;

function command(args: string[]) {
  return new Promise<string>((resolve, reject) => {
    const socket = createConnection(path);
    let response = '';
    socket.setTimeout(6000, () => socket.destroy(Error('Control timed out')));
    socket.on('connect', () => socket.write(JSON.stringify(args) + '\n'));
    socket.on('data', (data) => {
      response += data;
    });
    socket.on('error', reject);
    socket.on('end', () => resolve(response));
  });
}
async function health(origin: string) {
  try {
    const res = await fetch(origin + '/api/agent/workspaces', {
      signal: AbortSignal.timeout(3500),
      redirect: 'error',
    });
    return res.ok && Array.isArray(((await res.json()) as { workspaces?: unknown }).workspaces);
  } catch {
    return false;
  }
}
async function serve(port: number) {
  if (Buffer.byteLength(path) > 103) throw Error('Use a shorter TERM2_CONNECT_DIR');
  process.umask(0o077);
  const app = await local(dir, port);
  const saved =
    !process.env.CONNECT_EDGE && lstatSync(linkFile, { throwIfNoEntry: false })
      ? JSON.parse(readFileSync(linkFile, 'utf8'))
      : undefined;
  const edge = process.env.CONNECT_EDGE ?? saved?.edge;
  let online = false;
  let disconnect: (() => void) | undefined;
  const control = createServer((socket) => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(6000, () => socket.destroy());
    let buffer = '';
    socket.on('data', function read(data) {
      buffer += data;
      if (buffer.length > 4096) return socket.destroy();
      if (!buffer.includes('\n')) return;
      socket.off('data', read);
      void run(buffer).then(
        (result) => socket.end(JSON.stringify(result)),
        (e) => socket.end(JSON.stringify({ error: e.message }))
      );
    });
  });
  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    disconnect?.();
    control.close();
    await app.close();
  }
  async function run(line: string) {
    const [action, name, value] = JSON.parse(line);
    if (action === 'enable') {
      if (
        typeof name !== 'string' ||
        typeof value !== 'string' ||
        !/^http:\/\/127\.0\.0\.1:\d+$/.test(value) ||
        !(await health(value))
      )
        throw Error('Expected a running loopback Term2 web service');
      app.registry.add(name, value);
    }
    if (action === 'enable' || action === 'pair')
      return { url: (edge ?? app.url) + '/connect', ...app.registry.pair(name) };
    if (action === 'revoke' || action === 'disable') {
      if (action === 'revoke' && !value) throw Error('Device ID required');
      await app.revoke(name, action === 'revoke' ? value : undefined);
      return { ok: true };
    }
    const status = app.status();
    if (action === 'doctor')
      return Promise.all(
        status.machines.map(async (m) => ({
          name: m.name,
          reachable: await health(m.origin),
          connected: status.connections.filter((c) => c.name === m.name && c.active).length,
        }))
      );
    if (action === 'devices') return status.machines;
    if (action === 'status') return { ...status, ...(edge ? { edge, online } : {}) };
    if (action === 'stop') {
      void stop();
      return { ok: true };
    }
    throw Error(help);
  }
  try {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSocket()) {
      await command(['status']).then(
        () => {
          throw Error('Already running');
        },
        (e) => {
          if (e.code !== 'ECONNREFUSED') throw e;
          unlinkSync(path);
        }
      );
    }
    control.listen(path);
    await once(control, 'listening');
    chmodSync(path, 0o600);
    if (edge) {
      const token = saved?.token ?? readFileSync(process.env.CONNECT_TOKEN_FILE ?? 'link.key', 'utf8').trim();
      disconnect = uplink(app.url, edge, token, (value) => {
        online = value;
        if (value) console.log(`${edge}/connect`);
      });
    }
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    if (!edge) console.log(`${app.url}/connect`);
  } catch (e) {
    control.close();
    await app.close();
    throw e;
  }
}
try {
  if (!args.length || args[0] === '--help') console.log(help);
  else if (args[0] === 'link') {
    if (process.stdin.isTTY) throw Error('Supply the link token using stdin from a private file');
    const token = readFileSync(0, 'utf8').trim(),
      edge = args[1] ?? '';
    validateLink(edge, token);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.uid !== process.getuid?.() || st.mode & 0o077)
      throw Error('Private state directory required');
    writeFileSync(linkFile, JSON.stringify({ edge, token }), { flag: 'wx', mode: 0o600 });
    console.log('Link saved. Start or restart term2-connect serve.');
  } else if (args[0] === 'install-units')
    console.log(JSON.stringify((await import('./units.ts')).installUnits(args[1])));
  else if (
    ['login', 'machines', 'forget', 'workspaces', 'sessions', 'create', 'send', 'watch', 'abort'].includes(
      args[0]
    )
  )
    await (await import('./terminal.js')).terminal(args);
  else if (args[0] === 'serve') await serve(Number(args[1] ?? 8788));
  else {
    const response = JSON.parse(await command(args));
    if (response.error) throw Error(response.error);
    console.log(JSON.stringify(response, null, 2));
  }
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
}

import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import type { IdentityConfig } from './github.ts';
import { managed } from './authority.ts';
import { digest, secret } from './database.ts';
import { keepAlive, loadUI, slot } from './rendezvous.ts';
import { browserServer } from './shell.ts';
import { registration } from './registration.ts';
import { fallbacks, type Fallback, type Path } from './fallback.ts';

type Config = ((IdentityConfig & { databaseUrl: string }) | { origin: string; directory: string }) &
  Fallback & {
    bundle: string;
    legacyBundle?: string;
    port: number;
    bind?: string;
    stun?: string;
  };
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
type Admission = { machine: string; session?: string; expires?: number; path?: Path };
// Compose can supply an empty string for an unset STUN_URL.
export function stunEndpoint(origin: string, configured?: string) {
  if (configured === 'off') return undefined;
  return configured || (origin === 'https://connect.term2.dev' ? 'stun:stun.cloudflare.com:3478' : undefined);
}

export async function platform(cfg: Config) {
  const { origin } = cfg;
  const fallback = fallbacks(cfg);
  const address = new URL(origin).host;
  const stun = stunEndpoint(origin, cfg.stun);
  if (stun && !/^stun:[a-zA-Z0-9.-]+:\d{1,5}$/.test(stun)) throw Error('Invalid STUN endpoint');
  if ('fixture' in cfg && cfg.fixture && cfg.bind && cfg.bind !== '127.0.0.1')
    throw Error('Fixture must stay on loopback');
  const ui = loadUI(cfg.bundle);
  const legacy = cfg.legacyBundle ? loadUI(cfg.legacyBundle) : undefined;
  const legacyEntry = legacy?.get('/');
  if (legacy) {
    if (!legacyEntry || !ui.has('/')) throw Error('Both browser builds need an entry page');
    // Only the HTML varies by machine. Shared immutable asset paths must agree.
    for (const [path, item] of legacy) {
      if (path === '/') continue;
      const existing = ui.get(path);
      if (existing && (existing.mime !== item.mime || !existing.data.equals(item.data)))
        throw Error('Conflicting browser asset: ' + path);
      ui.set(path, item);
    }
  }
  if (cfg.relay) {
    ui.set('/connect/relay.js', {
      mime: 'text/javascript',
      data: readFileSync(new URL('../dist/browser/relay.js', import.meta.url)),
    });
  }
  for (const filename of ['account.html', 'account.js', 'account.css', 'diagnostics.js']) {
    ui.set(filename.endsWith('html') ? '/account' : '/' + filename, {
      mime: filename.endsWith('html')
        ? 'text/html; charset=utf-8'
        : filename.endsWith('css')
          ? 'text/css'
          : 'text/javascript',
      data: readFileSync(new URL('../public/' + filename, import.meta.url)),
    });
  }
  const routes = new Map<string, ReturnType<typeof slot>>();
  const sessions = new Map<WebSocket, Admission>();
  const admissions = new WeakMap<IncomingMessage, Admission>();
  const auth =
    'directory' in cfg ? (await import('./owner.ts')).owner(cfg.directory, origin) : await managed(cfg);
  const registrations = registration(auth);
  const accountHosts = new Map<string, WebSocket>();
  const capable = new WeakSet<WebSocket>();
  const agentHosts = new WeakSet<WebSocket>();
  function paths(machine: string) {
    const host = accountHosts.get(machine);
    return host && host.readyState === 1 && capable.has(host) ? fallback.paths : [];
  }
  // Bound allocations globally for the single-host beta; do not trust forwarded IPs.
  let resetAt = Date.now() + 60000,
    starts = 0,
    upgrades = 0;
  function allow(kind: 'login' | 'upgrade') {
    if (Date.now() >= resetAt) {
      resetAt = Date.now() + 60000;
      starts = upgrades = 0;
    }
    return kind === 'login' ? ++starts <= 60 : ++upgrades <= 600;
  }
  let generation = 0;
  const server = browserServer(
    ui,
    () => address,
    async (req, res) => {
      const url = new URL(req.url!, origin),
        path = url.pathname;
      const reply = (status: number, value: unknown = {}) => {
        res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
        return true;
      };
      if (path === '/healthz') {
        await auth.health();
        const revision = process.env.CONNECT_REVISION;
        return reply(200, {
          ready: true,
          revision: /^[0-9a-f]{40}$/.test(revision ?? '') ? revision : undefined,
        });
      }
      if (
        path === '/account' ||
        path === '/account.js' ||
        path === '/diagnostics.js' ||
        path === '/account.css'
      ) {
        res.setHeader(
          'content-security-policy',
          "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
        );
        return false;
      }
      if (path === '/auth/owner' && req.method === 'POST' && auth.login.kind === 'owner') {
        if (req.headers.origin !== origin || req.headers['x-term2-action'] !== '1') return reply(403);
        if (!allow('login')) return reply(429);
        let code = '';
        for await (const part of req) {
          code += part;
          if (code.length > 64) return reply(400);
        }
        const cookie = auth.login.exchange(code);
        if (!cookie) return reply(403);
        res.setHeader('set-cookie', cookie);
        return reply(200);
      }
      if (path === '/auth/login' && req.method === 'GET' && auth.login.kind === 'github') {
        if (!allow('login')) return reply(429);
        await auth.login.start(res);
        return true;
      }
      if (path === '/auth/callback' && req.method === 'GET' && auth.login.kind === 'github') {
        await auth.login.callback(req, res, url.searchParams);
        return true;
      }
      if (path.startsWith('/_next/static/')) return false;
      if (path === '/register/start' && req.method === 'POST') {
        if (req.headers.origin) return reply(403);
        if (!allow('login')) return reply(429);
        const name = url.searchParams.get('name') ?? '';
        if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(name)) return reply(400);
        const result = registrations.start(name);
        return result ? reply(201, result) : reply(429);
      }
      if (path === '/register/poll' && req.method === 'POST') {
        if (req.headers.origin) return reply(403);
        const bearer = req.headers.authorization?.match(/^Bearer ([\w-]{43})$/)?.[1];
        if (!bearer) return reply(410);
        const result = await registrations.poll(bearer);
        return reply(result.status, result.value);
      }
      const session = await auth.identify(req);
      if (!session) {
        if (path === '/' || path === '/connect' || path === '/connect/devices.html') {
          res.writeHead(302, { location: '/account' }).end();
          return true;
        }
        return reply(401, { login: auth.login.kind });
      }
      if (legacyEntry && req.method === 'GET' && path === '/') {
        const id = url.searchParams.get('machine') ?? '';
        // The manual device picker navigates to / and retains its device in
        // sessionStorage. Only account hosts negotiate the compact protocol.
        const host = uuid.test(id) && (await auth.owns(session.owner, id)) ? accountHosts.get(id) : undefined;
        if (!id || (host?.readyState === 1 && !agentHosts.has(host))) {
          res.writeHead(200, { 'content-type': legacyEntry.mime }).end(legacyEntry.data);
          return true;
        }
      }
      if (req.method === 'GET' && path === '/me') {
        const rows = await auth.machines(session.owner);
        return reply(200, {
          owner: session.owner,
          machines: rows.map((m) => ({
            ...m,
            online: !!routes.get(m.id)?.online(),
            ...(paths(m.id).length ? { paths: paths(m.id) } : {}),
            ...(routes.get(m.id)?.online() && accountHosts.get(m.id)?.readyState === 1
              ? { accountAccess: true }
              : {}),
          })),
        });
      }
      if (req.method === 'GET' && path === '/connect/ice') return reply(200, { stun });
      if (req.method === 'GET' && path === '/connect') {
        res.writeHead(302, { location: '/account' }).end();
        return true;
      }
      if (req.method === 'GET') return false;
      if (req.method !== 'POST' || req.headers.origin !== origin || req.headers['x-term2-action'] !== '1')
        return reply(403);
      if (path === '/logout') {
        await auth.logout(session.hash);
        generation++;
        for (const [ws, a] of sessions) if (a.session === session.hash) ws.terminate();
        res.setHeader('set-cookie', auth.clear);
        res.setHeader('clear-site-data', '"storage"');
        return reply(200);
      }
      if (path === '/register/approve' || path === '/register/preview') {
        if (!allow('login')) return reply(429);
        let code = '';
        for await (const part of req) {
          code += part;
          if (code.length > 8) return reply(400);
        }
        if (path === '/register/preview') {
          const result = registrations.preview(code);
          return result ? reply(200, result) : reply(410);
        }
        return registrations.approve(code, session.owner) ? reply(200) : reply(410);
      }
      if (path === '/machines') {
        const name = url.searchParams.get('name') ?? '';
        if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(name)) return reply(400);
        const id = randomUUID(),
          token = secret();
        return (await auth.add(session.owner, id, name, digest(token)))
          ? reply(201, { id, token })
          : reply(409);
      }
      const id = url.searchParams.get('id') ?? '';
      if (path === '/remove' && uuid.test(id)) {
        if (!(await auth.remove(session.owner, id))) return reply(404);
        generation++;
        routes.get(id)?.close();
        routes.delete(id);
        return reply(200);
      }
      return reply(404);
    }
  );
  async function authorize(req: IncomingMessage): Promise<Admission | undefined> {
    if (req.headers.host !== address) return;
    if (req.url === '/host' && !req.headers.origin) {
      const bearer = req.headers.authorization?.match(/^Bearer ([\w-]{43})$/)?.[1];
      if (!bearer) return;
      const machine = await auth.resolve(digest(bearer));
      if (machine) return { machine };
      return;
    }
    if (req.headers.origin !== origin) return;
    const url = new URL(req.url!, origin),
      machine = url.searchParams.get('machine') ?? '';
    if (url.pathname !== '/connect/signal' || !uuid.test(machine)) return;
    const session = await auth.identify(req);
    if (!session) return;
    const path = url.searchParams.get('path') ?? 'direct';
    if (path !== 'direct' && path !== 'turn' && path !== 'websocket') return;
    if (await auth.owns(session.owner, machine))
      return { machine, session: session.hash, expires: session.expires, path };
  }
  const sockets = new WebSocketServer({
    server,
    maxPayload: 98304,
    perMessageDeflate: false,
    verifyClient: ({ req }, done) => {
      if (!allow('upgrade') || sessions.size >= 256) return done(false, 429);
      const before = generation;
      void authorize(req).then(
        (a) => {
          if (!a) return done(false, 403);
          // Another owner's logout/removal also advances the global generation.
          // Discard the stale decision, but let valid hosts re-authorize.
          if (before !== generation) return done(false, 503);
          if (sockets.clients.size >= 256) return done(false, 429);
          admissions.set(req, a);
          done(true);
        },
        () => done(false, 503)
      );
    },
  });
  const heartbeat = keepAlive(sockets);
  sockets.on('connection', (ws, req) => {
    const admission = admissions.get(req)!;
    const { machine, expires } = admission;
    if (admission.path && admission.path !== 'direct' && !paths(machine).includes(admission.path))
      return ws.close(4002);
    let route = routes.get(machine);
    if (!route && admission.session) return ws.close(4002);
    if (!route) {
      route = slot(stun, fallback.machine(machine));
      routes.set(machine, route);
    }
    sessions.set(ws, admission);
    const timer = expires ? setTimeout(() => ws.terminate(), Math.max(0, expires - Date.now())) : undefined;
    if (!admission.session && !route.online() && req.headers['x-term2-account-access'] === '1') {
      accountHosts.set(machine, ws);
      if (req.headers['x-term2-agent-view'] === '1') agentHosts.add(ws);
      if (req.headers['x-term2-fallback'] === '1') capable.add(ws);
    }
    route.attach(ws, !admission.session, accountHosts.has(machine), admission.path);
    ws.once('close', () => {
      clearTimeout(timer);
      sessions.delete(ws);
      if (accountHosts.get(machine) === ws) accountHosts.delete(machine);
      if (routes.get(machine) === route && !route.online()) routes.delete(machine);
    });
  });
  const gc = setInterval(() => {
    void auth.expire().catch(() => console.error('Expiry cleanup failed'));
  }, 300000);
  let closing = false;
  async function close() {
    if (closing) return;
    closing = true;
    generation++;
    clearInterval(heartbeat);
    clearInterval(gc);
    for (const ws of sockets.clients) ws.terminate();
    sockets.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await auth.close();
  }
  auth.onLost(() => {
    console.error('Lost coordinator lease');
    process.exitCode = 1;
    void close();
  });
  try {
    server.listen(cfg.port, cfg.bind ?? '127.0.0.1');
    await once(server, 'listening');
  } catch (e) {
    await close();
    throw e;
  }
  return { close };
}

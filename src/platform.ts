import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { github, type IdentityConfig } from './github.ts';
import { database, digest, secret } from './database.ts';
import { keepAlive, loadUI, slot } from './rendezvous.ts';
import { browserServer } from './shell.ts';

type Config = IdentityConfig & {
  databaseUrl: string;
  bundle: string;
  port: number;
  bind?: string;
  stun?: string;
};
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
type Admission = { machine: string; session?: string; expires?: number };
export async function platform(cfg: Config) {
  const { origin } = cfg;
  const address = new URL(origin).host;
  if (cfg.stun && !/^stun:[a-zA-Z0-9.-]+:\d{1,5}$/.test(cfg.stun)) throw Error('Invalid STUN endpoint');
  if (cfg.fixture && cfg.bind && cfg.bind !== '127.0.0.1') throw Error('Fixture must stay on loopback');
  const db = await database(cfg.databaseUrl);
  const auth = github(cfg, db);
  const ui = loadUI(cfg.bundle);
  for (const filename of ['account.html', 'account.js', 'account.css']) {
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
  // This version deliberately has exactly one authority for live sockets. Fail
  // closed on loss of the dedicated lock connection instead of serving stale grants.
  const lease = await db.connect();
  if (!(await lease.query('SELECT pg_try_advisory_lock(9187222) AS held')).rows[0].held) {
    lease.release();
    await db.end();
    throw Error('Another coordinator is active');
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
        await lease.query('SELECT 1');
        return reply(200, { ready: true });
      }
      if (path === '/account' || path === '/account.js' || path === '/account.css') {
        res.setHeader(
          'content-security-policy',
          "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
        );
        return false;
      }
      if (path === '/auth/login' && req.method === 'GET') {
        if (!allow('login')) return reply(429);
        await auth.login(res);
        return true;
      }
      if (path === '/auth/callback' && req.method === 'GET') {
        await auth.callback(req, res, url.searchParams);
        return true;
      }
      if (path.startsWith('/_next/static/')) return false;
      const session = await auth.identify(req);
      if (!session) {
        if (path === '/' || path === '/connect' || path === '/connect/devices.html') {
          res.writeHead(302, { location: '/account' }).end();
          return true;
        }
        return reply(401);
      }
      if (req.method === 'GET' && path === '/me') {
        const { rows } = await db.query('SELECT id,name FROM machines WHERE owner=$1 ORDER BY name', [
          session.owner,
        ]);
        return reply(200, {
          owner: session.owner,
          machines: rows.map((m) => ({ ...m, online: !!routes.get(m.id)?.online() })),
        });
      }
      if (req.method === 'GET' && path === '/connect/ice') return reply(200, { stun: cfg.stun });
      if (req.method === 'GET' && path === '/connect') {
        res.writeHead(302, { location: '/account' }).end();
        return true;
      }
      if (req.method === 'GET') return false;
      if (req.method !== 'POST' || req.headers.origin !== origin || req.headers['x-term2-action'] !== '1')
        return reply(403);
      if (path === '/logout') {
        await db.query('DELETE FROM browser_sessions WHERE session_hash=$1', [session.hash]);
        generation++;
        for (const [ws, a] of sessions) if (a.session === session.hash) ws.terminate();
        res.setHeader('set-cookie', auth.clear);
        res.setHeader('clear-site-data', '"storage"');
        return reply(200);
      }
      if (path === '/machines') {
        const name = url.searchParams.get('name') ?? '';
        if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(name)) return reply(400);
        const id = randomUUID(),
          token = secret();
        const result = await db.query(
          'INSERT INTO machines(id,owner,name,token_hash) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
          [id, session.owner, name, digest(token)]
        );
        return result.rowCount ? reply(201, { id, token }) : reply(409);
      }
      const id = url.searchParams.get('id') ?? '';
      if (path === '/remove' && uuid.test(id)) {
        const result = await db.query('DELETE FROM machines WHERE owner=$1 AND id=$2', [session.owner, id]);
        if (!result.rowCount) return reply(404);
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
      const { rows } = await db.query('SELECT id,owner FROM machines WHERE token_hash=$1', [digest(bearer)]);
      if (rows.length && cfg.allowedIds.has(rows[0].owner)) return { machine: rows[0].id };
      return;
    }
    if (req.headers.origin !== origin) return;
    const url = new URL(req.url!, origin),
      machine = url.searchParams.get('machine') ?? '';
    if (url.pathname !== '/connect/signal' || !uuid.test(machine)) return;
    const session = await auth.identify(req);
    if (!session) return;
    const result = await db.query('SELECT 1 FROM machines WHERE id=$1 AND owner=$2', [
      machine,
      session.owner,
    ]);
    if (result.rowCount) return { machine, session: session.hash, expires: session.expires };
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
          if (!a || before !== generation) return done(false, 403);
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
    let route = routes.get(machine);
    if (!route && admission.session) return ws.close(4002);
    if (!route) {
      route = slot();
      routes.set(machine, route);
    }
    sessions.set(ws, admission);
    const timer = expires ? setTimeout(() => ws.terminate(), Math.max(0, expires - Date.now())) : undefined;
    route.attach(ws, !admission.session);
    ws.once('close', () => {
      clearTimeout(timer);
      sessions.delete(ws);
      if (routes.get(machine) === route && !route.online()) routes.delete(machine);
    });
  });
  const gc = setInterval(() => {
    void db
      .query(
        'DELETE FROM login_attempts WHERE expires_at<=now(); DELETE FROM browser_sessions WHERE expires_at<=now()'
      )
      .catch(() => console.error('Expiry cleanup failed'));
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
    lease.release(true);
    await db.end();
  }
  lease.on('error', () => {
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

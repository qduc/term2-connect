import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Pool } from 'pg';
import { digest, secret } from './database.ts';

export type IdentityConfig = {
  origin: string;
  clientId: string;
  clientSecret: string;
  allowedIds: ReadonlySet<string> | 'all-github-users';
  fixture?: string;
};
// The same policy applies to new logins, existing sessions and machine uplinks.
export function admitted(policy: IdentityConfig['allowedIds'], owner: string) {
  return /^[1-9]\d*$/.test(owner) && (policy === 'all-github-users' || policy.has(owner));
}
export function github(config: IdentityConfig, db: Pool) {
  const { origin, clientId, clientSecret, allowedIds, fixture } = config;
  const lab = !!fixture;
  const loop = /^http:\/\/127\.0\.0\.1:\d+$/;
  if (
    lab
      ? !loop.test(fixture!) || !loop.test(origin)
      : !origin.startsWith('https://') || new URL(origin).origin !== origin
  )
    throw Error('Insecure OAuth configuration');
  if (!clientId || !clientSecret || (allowedIds !== 'all-github-users' && !allowedIds.size))
    throw Error('Missing GitHub configuration or allowed IDs');
  const redirect_uri = origin + '/auth/callback';
  const base = fixture ?? 'https://github.com';
  const prefix = lab ? 'lab-' : '__Host-';
  const cookie = (key: string, value: string, ttl: number) =>
    `${prefix}${key}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${ttl}${lab ? '' : '; Secure'}`;
  function read(req: IncomingMessage, key: string) {
    const name = prefix + key + '=';
    return (
      req.headers.cookie
        ?.split(/;\s*/)
        .find((c) => c.startsWith(name))
        ?.slice(name.length) ?? ''
    );
  }
  async function identify(req: IncomingMessage) {
    const value = read(req, 'session');
    if (!value) return;
    const hash = digest(value);
    const r = await db.query(
      'SELECT owner,expires_at FROM browser_sessions WHERE session_hash=$1 AND expires_at>now()',
      [hash]
    );
    const row = r.rows[0];
    if (row && admitted(allowedIds, row.owner))
      return { owner: row.owner as string, hash, expires: Number(row.expires_at) };
  }
  async function login(res: ServerResponse) {
    const state = secret(),
      verifier = secret();
    await db.query('INSERT INTO login_attempts (state_hash,verifier) VALUES ($1,$2)', [
      digest(state),
      verifier,
    ]);
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri,
      state,
      code_challenge: digest(verifier),
      code_challenge_method: 'S256',
      scope: '',
    });
    res
      .writeHead(302, {
        'set-cookie': cookie('state', state, 300),
        location: `${base}/login/oauth/authorize?${params}`,
      })
      .end();
  }
  async function callback(req: IncomingMessage, res: ServerResponse, query: URLSearchParams) {
    const state = query.get('state'),
      code = query.get('code');
    const deny = () => res.writeHead(403).end('Sign in failed. Start again from /account.');
    if (!state || !code || state !== read(req, 'state')) return deny();
    const result = await db.query(
      'DELETE FROM login_attempts WHERE state_hash=$1 AND expires_at>now() RETURNING verifier',
      [digest(state)]
    );
    if (!result.rowCount) return deny();
    const token = await fetch(base + '/login/oauth/access_token', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
      headers: { accept: 'application/json' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri,
        code,
        code_verifier: result.rows[0].verifier,
      }),
    });
    if (!token.ok) return deny();
    const { access_token } = (await token.json()) as { access_token?: string };
    if (!access_token) return deny();
    const profile = await fetch((fixture ?? 'https://api.github.com') + '/user', {
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
      headers: { authorization: `Bearer ${access_token}`, 'user-agent': 'term2-connect' },
    });
    if (!profile.ok) return deny();
    const { id } = (await profile.json()) as { id: number };
    if (!Number.isSafeInteger(id) || !admitted(allowedIds, String(id))) return deny();
    const session = secret();
    await db.query('INSERT INTO accounts(github_id) VALUES ($1) ON CONFLICT DO NOTHING', [id]);
    await db.query('INSERT INTO browser_sessions(session_hash,owner) VALUES ($1,$2)', [digest(session), id]);
    res
      .writeHead(303, {
        'set-cookie': [cookie('state', '', 0), cookie('session', session, 43200)],
        location: '/account',
      })
      .end();
  }
  return { identify, login, callback, clear: cookie('session', '', 0) };
}

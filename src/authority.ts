import type { IncomingMessage, ServerResponse } from 'node:http';
import { database } from './database.ts';
import { admitted, github, type IdentityConfig } from './github.ts';

export type Authority = {
  identify(req: IncomingMessage): Promise<{ owner: string; hash: string; expires: number } | undefined>;
  login:
    | {
        kind: 'github';
        start(res: ServerResponse): Promise<void>;
        callback(req: IncomingMessage, res: ServerResponse, query: URLSearchParams): Promise<unknown>;
      }
    | { kind: 'owner'; exchange(code: string): string | undefined };
  clear: string;
  logout(hash: string): Promise<void>;
  machines(owner: string): Promise<Array<{ id: string; name: string }>>;
  add(owner: string, id: string, name: string, hash: string): Promise<boolean>;
  remove(owner: string, id: string): Promise<boolean>;
  owns(owner: string, id: string): Promise<boolean>;
  resolve(hash: string): Promise<string | undefined>;
  health(): Promise<void>;
  expire(): Promise<void>;
  onLost(stop: () => void): void;
  close(): Promise<void>;
};

export async function managed(cfg: IdentityConfig & { databaseUrl: string }): Promise<Authority> {
  const db = await database(cfg.databaseUrl);
  const auth = github(cfg, db);
  const lease = await db.connect();
  if (!(await lease.query('SELECT pg_try_advisory_lock(9187222) AS held')).rows[0].held) {
    lease.release();
    await db.end();
    throw Error('Another coordinator is active');
  }
  return {
    identify: auth.identify,
    clear: auth.clear,
    login: { kind: 'github', start: auth.login, callback: auth.callback },
    async logout(hash) {
      await db.query('DELETE FROM browser_sessions WHERE session_hash=$1', [hash]);
    },
    async machines(owner) {
      return (await db.query('SELECT id,name FROM machines WHERE owner=$1 ORDER BY name', [owner])).rows;
    },
    async add(owner, id, name, hash) {
      return !!(
        await db.query(
          'INSERT INTO machines(id,owner,name,token_hash) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
          [id, owner, name, hash]
        )
      ).rowCount;
    },
    async remove(owner, id) {
      return !!(await db.query('DELETE FROM machines WHERE owner=$1 AND id=$2', [owner, id])).rowCount;
    },
    async owns(owner, id) {
      return !!(await db.query('SELECT 1 FROM machines WHERE id=$1 AND owner=$2', [id, owner])).rowCount;
    },
    async resolve(hash) {
      const { rows } = await db.query('SELECT id,owner FROM machines WHERE token_hash=$1', [hash]);
      if (rows.length && admitted(cfg.allowedIds, rows[0].owner)) return rows[0].id;
    },
    async health() {
      await lease.query('SELECT 1');
    },
    async expire() {
      await db.query(
        'DELETE FROM login_attempts WHERE expires_at<=now(); DELETE FROM browser_sessions WHERE expires_at<=now()'
      );
    },
    onLost(stop) {
      lease.on('error', stop);
    },
    async close() {
      lease.release(true);
      await db.end();
    },
  };
}

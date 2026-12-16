import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { mkdirSync, lstatSync } from 'node:fs';
import type { Authority } from './authority.ts';
import { digest, secret } from './database.ts';

function checkDirectory(dir: string) {
  const info = lstatSync(dir);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077)
    throw Error('Use a private 0700 directory owned by the coordinator user');
}

function existing(dir: string) {
  checkDirectory(dir);
  const path = join(dir, 'connect.sqlite');
  if (!lstatSync(path).isFile()) throw Error('Start the coordinator first');
  return new DatabaseSync(path);
}

function exclusive(dir: string) {
  const lock = new DatabaseSync(join(dir, 'coordinator.lock'));
  try {
    lock.exec('BEGIN EXCLUSIVE');
    return lock;
  } catch {
    lock.close();
    throw Error('Another coordinator is active');
  }
}

// Only offline: closing the coordinator first also ends every live attachment.
export function resetSessions(dir: string) {
  checkDirectory(dir);
  const lock = exclusive(dir);
  try {
    const db = existing(dir);
    try {
      db.exec('BEGIN IMMEDIATE; DELETE FROM sessions; DELETE FROM bootstrap; COMMIT');
    } finally {
      db.close();
    }
  } finally {
    lock.close();
  }
}

// The ability to execute the owner-code command in the container is the only
// bootstrap privilege. No network setup window, default password or logged key.
export function ownerCode(dir: string) {
  const db = existing(dir);
  try {
    const code = secret();
    db.prepare('INSERT OR REPLACE INTO bootstrap (id,hash,expires) VALUES (1,?,?)').run(
      digest(code),
      Date.now() + 300000
    );
    return code;
  } finally {
    db.close();
  }
}

export function owner(dir: string, origin: string): Authority {
  const loop = /^http:\/\/127\.0\.0\.1:\d+$/.test(origin);
  if (new URL(origin).origin !== origin || (!loop && !origin.startsWith('https://')))
    throw Error('Use an HTTPS origin or http://127.0.0.1:PORT');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  checkDirectory(dir);
  // An independent SQLite file holds the lifetime lock; the data file stays
  // writable by the short-lived owner-code process. Crash releases the lock.
  const lock = exclusive(dir);
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(join(dir, 'connect.sqlite'));
    db.exec('PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL; BEGIN IMMEDIATE');
    const version = db.prepare('PRAGMA user_version').get()!.user_version;
    if (version === 0)
      db.exec(`
      CREATE TABLE bootstrap(id INTEGER PRIMARY KEY CHECK(id=1),hash TEXT NOT NULL,expires INTEGER NOT NULL) STRICT;
      CREATE TABLE sessions(hash TEXT PRIMARY KEY,expires INTEGER NOT NULL) STRICT;
      CREATE TABLE machines(id TEXT PRIMARY KEY,name TEXT NOT NULL UNIQUE,token_hash TEXT NOT NULL UNIQUE) STRICT;
      PRAGMA user_version=1;
    `);
    else if (version !== 1) throw Error('Unsupported SQLite schema');
    db.exec('COMMIT');
  } catch (e) {
    db?.close();
    lock.close();
    throw e;
  }
  const store = db;
  const cookieName = loop ? `term2-owner-${new URL(origin).port}` : '__Host-term2-owner';
  const cookie = (value: string, ttl: number) =>
    `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${ttl}${loop ? '' : '; Secure'}`;
  return {
    clear: cookie('', 0),
    login: {
      kind: 'owner',
      exchange(code) {
        if (!/^[\w-]{43}$/.test(code)) return;
        const now = Date.now();
        const used = store.prepare('DELETE FROM bootstrap WHERE hash=? AND expires>?').run(digest(code), now);
        if (!used.changes) return;
        const session = secret();
        store.prepare('INSERT INTO sessions VALUES(?,?)').run(digest(session), now + 43200000);
        return cookie(session, 43200);
      },
    },
    async identify(req) {
      const value = req.headers.cookie
        ?.split(/;\s*/)
        .find((c) => c.startsWith(cookieName + '='))
        ?.slice(cookieName.length + 1);
      if (!value) return;
      const hash = digest(value);
      const row = store
        .prepare('SELECT expires FROM sessions WHERE hash=? AND expires>?')
        .get(hash, Date.now());
      if (row) return { owner: 'owner', hash, expires: Number(row.expires) };
    },
    async logout(hash) {
      store.prepare('DELETE FROM sessions WHERE hash=?').run(hash);
    },
    async machines() {
      return store.prepare('SELECT id,name FROM machines ORDER BY name').all() as {
        id: string;
        name: string;
      }[];
    },
    async add(_, id, name, hash) {
      return !!store.prepare('INSERT OR IGNORE INTO machines VALUES(?,?,?)').run(id, name, hash).changes;
    },
    async remove(_, id) {
      return !!store.prepare('DELETE FROM machines WHERE id=?').run(id).changes;
    },
    async owns(_, id) {
      return !!store.prepare('SELECT 1 FROM machines WHERE id=?').get(id);
    },
    async resolve(hash) {
      return store.prepare('SELECT id FROM machines WHERE token_hash=?').get(hash)?.id as string | undefined;
    },
    async health() {
      store.prepare('SELECT count(*) FROM machines').get();
    },
    async expire() {
      const now = Date.now();
      for (const table of ['bootstrap', 'sessions'])
        store.prepare(`DELETE FROM ${table} WHERE expires<=?`).run(now);
    },
    onLost() {},
    async close() {
      store.close();
      lock.close();
    },
  };
}

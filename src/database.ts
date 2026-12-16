import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';

export const digest = (value: string) => createHash('sha256').update(value).digest('base64url');
export const secret = () => randomBytes(32).toString('base64url');
export async function database(url: string) {
  const { default: pg } = await import('pg');
  const db = new pg.Pool({
    connectionString: url,
    max: 10,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
  });
  db.on('error', () => console.error('Database connection interrupted'));
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(9187221)');
    await client.query(
      'CREATE TABLE IF NOT EXISTS migrations (name text PRIMARY KEY, checksum text NOT NULL)'
    );
    const dir = new URL('../migrations/', import.meta.url);
    for (const name of readdirSync(dir)
      .filter((n) => /^\d{3}-.+\.sql$/.test(n))
      .sort()) {
      const sql = readFileSync(new URL(name, dir), 'utf8');
      const old = await client.query('SELECT checksum FROM migrations WHERE name=$1', [name]);
      if (old.rowCount) {
        if (old.rows[0].checksum !== digest(sql)) throw Error('Migration changed: ' + name);
        continue;
      }
      await client.query(sql);
      await client.query('INSERT INTO migrations VALUES ($1,$2)', [name, digest(sql)]);
    }
    await client.query('COMMIT');
    return db;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

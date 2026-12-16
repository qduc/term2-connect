import { randomInt, randomUUID } from 'node:crypto';
import { digest, secret } from './database.ts';
import type { Authority } from './authority.ts';

type Entry = {
  code: string;
  name: string;
  expires: number;
  owner?: string;
};

export function registration(auth: Authority) {
  const entries = new Map<string, Entry>();
  const codes = new Map<string, string>();
  function remove(key: string, entry: Entry) {
    entries.delete(key);
    codes.delete(entry.code);
  }
  function clean() {
    for (const [key, entry] of entries) if (entry.expires <= Date.now()) remove(key, entry);
  }
  function lookup(code: string) {
    clean();
    const key = codes.get(code.toUpperCase());
    return key ? entries.get(key) : undefined;
  }
  return {
    start(name: string) {
      clean();
      if (entries.size >= 256) return;
      let code: string;
      do {
        code = Array.from({ length: 8 }, () => '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'[randomInt(32)]).join('');
      } while (codes.has(code));
      const deviceCode = secret(),
        key = digest(deviceCode);
      entries.set(key, { code, name, expires: Date.now() + 5 * 60_000 });
      codes.set(code, key);
      return { code, deviceCode };
    },
    preview(code: string) {
      const entry = lookup(code);
      return entry && !entry.owner ? { name: entry.name } : undefined;
    },
    approve(code: string, owner: string) {
      const entry = lookup(code);
      if (!entry || entry.owner) return false;
      entry.owner = owner;
      return true;
    },
    async poll(deviceCode: string) {
      clean();
      const key = digest(deviceCode),
        entry = entries.get(key);
      if (!entry) return { status: 410 };
      if (!entry.owner) return { status: 202 };
      // Consume before awaiting the database. Never retain a machine credential
      // while waiting for the CLI, or register a host that abandoned login.
      remove(key, entry);
      const id = randomUUID(),
        token = secret();
      return (await auth.add(entry.owner, id, entry.name, digest(token)))
        ? { status: 200, value: { id, name: entry.name, token } }
        : { status: 409 };
    },
  };
}

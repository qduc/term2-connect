import { generateKeyPairSync, createPublicKey, randomBytes, sign, verify } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, lstatSync } from 'node:fs';
import { join } from 'node:path';

type Device = { key: string; added: number };
type Machine = { origin: string; secret: string; publicKey: string; devices: Record<string, Device> };
type Pairing = { machine: string; expires: number };
export const token = () => randomBytes(24).toString('base64url');
export function message(...fields: string[]) {
  return Buffer.from(JSON.stringify(['term2-local-v1', ...fields]));
}
export function valid(key: string, signature: string, ...fields: string[]) {
  const pub = createPublicKey({ key: Buffer.from(key, 'base64'), type: 'spki', format: 'der' });
  return (
    pub.asymmetricKeyType === 'ec' &&
    pub.asymmetricKeyDetails?.namedCurve === 'prime256v1' &&
    verify(
      'sha256',
      message(...fields),
      { key: pub, dsaEncoding: 'ieee-p1363' },
      Buffer.from(signature, 'base64')
    )
  );
}
export function signed(secret: string, ...fields: string[]) {
  return sign('sha256', message(...fields), { key: secret, dsaEncoding: 'ieee-p1363' }).toString('base64');
}

// Single local owner, single writer (the loopback coordinator). No browser administration.
export class Registry {
  #file: string;
  #machines: Record<string, Machine>;
  #pending = new Map<string, Pairing>();
  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const st = lstatSync(directory);
    if (!st.isDirectory() || st.uid !== process.getuid?.() || st.mode & 0o077)
      throw Error('Use a private, owner-only state directory');
    this.#file = join(directory, 'hosts.json');
    this.#machines = existsSync(this.#file) ? JSON.parse(readFileSync(this.#file, 'utf8')) : {};
  }
  #save(next: Record<string, Machine>) {
    const tmp = this.#file + '.' + token();
    writeFileSync(tmp, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
    renameSync(tmp, this.#file);
    this.#machines = next;
  }
  get(name: string) {
    if (!Object.hasOwn(this.#machines, name)) throw Error('Unknown machine');
    return this.#machines[name];
  }
  list() {
    return Object.entries(this.#machines).map(([name, m]) => ({
      name,
      origin: m.origin,
      devices: Object.entries(m.devices).map(([id, d]) => ({ id, added: d.added })),
    }));
  }
  add(name: string, origin: string) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(name) || Object.hasOwn(this.#machines, name))
      throw Error('Invalid or duplicate machine name');
    if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(origin) || new URL(origin).origin !== origin)
      throw Error('Expected http://127.0.0.1:PORT');
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const secret = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
    this.#save({
      ...this.#machines,
      [name]: {
        origin,
        secret,
        publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
        devices: {},
      },
    });
  }
  pair(name: string) {
    this.get(name);
    for (const [id, p] of this.#pending)
      if (p.expires <= Date.now() || p.machine === name) this.#pending.delete(id);
    const code = token();
    const expires = Date.now() + 300000;
    this.#pending.set(code, { machine: name, expires });
    return { code, expires, machine: name };
  }
  enroll(code: string, key: string, proof: string) {
    const pair = this.#pending.get(code);
    if (!pair || pair.expires <= Date.now() || !valid(key, proof, 'enroll', code, key))
      throw Error('Invalid enrollment');
    const name = pair.machine,
      m = this.get(name),
      id = token();
    this.#save({
      ...this.#machines,
      [name]: { ...m, devices: { ...m.devices, [id]: { key, added: Date.now() } } },
    });
    this.#pending.delete(code);
    return { name, id, host: m.publicKey };
  }
  device(name: string, id: string) {
    const m = this.get(name);
    if (!Object.hasOwn(m.devices, id)) throw Error('Unpaired device');
    return m.devices[id];
  }
  revoke(name: string, id?: string) {
    const next = { ...this.#machines },
      m = this.get(name);
    if (id) {
      this.device(name, id);
      const devices = { ...m.devices };
      delete devices[id];
      next[name] = { ...m, devices };
    } else delete next[name];
    this.#save(next);
    for (const [key, p] of this.#pending) if (p.machine === name) this.#pending.delete(key);
  }
}

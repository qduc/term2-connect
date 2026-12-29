import { createHmac, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';

function validHost(host: string) {
  if (host.startsWith('[')) return isIP(host.slice(1, -1)) === 6;
  if (/^[0-9.]+$/.test(host)) return isIP(host) === 4;
  return (
    host.length <= 253 &&
    host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
  );
}

function validEndpoint(url: string) {
  const match = /^(turns?):(\[[0-9a-fA-F:.]+\]|[a-zA-Z0-9.-]+):([1-9]\d{0,4})\?transport=(udp|tcp)$/.exec(
    url
  );
  if (!match) return false;
  const [, scheme, host, port, transport] = match;
  return validHost(host) && Number(port) <= 65535 && (scheme === 'turn' || transport === 'tcp');
}

export function turnIssuer(urls: string | undefined, secret: string | undefined) {
  if (urls === undefined && secret === undefined) return undefined;
  const endpoints = urls?.split(',').map((url) => url.trim());
  if (!endpoints?.every(validEndpoint) || endpoints.length > 8) throw Error('Invalid TURN endpoints');
  if (!secret || Buffer.byteLength(secret.trim()) < 32) throw Error('Invalid TURN secret');

  // coturn REST credentials. Use an opaque identity independent of account or device IDs.
  return () => {
    const username = Math.floor(Date.now() / 1000) + 600 + ':' + randomBytes(16).toString('hex');
    const credential = createHmac('sha1', secret).update(username).digest('base64');
    return { urls: [...endpoints], username, credential };
  };
}

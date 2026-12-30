import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';

export type Shell = Map<string, { mime: string; data: Buffer }>;
export function browserServer(
  ui: Shell,
  port: () => string,
  handle?: (req: IncomingMessage, res: ServerResponse) => Promise<boolean>
) {
  const shared = [
    'channel.js',
    'link.js',
    'session.js',
    'compact.js',
    'binding.js',
    'selection.js',
    'ice.js',
    'resume.js',
  ];
  for (const file of [...shared, 'browser.js', 'bootstrap.js', 'devices.html']) {
    const path = shared.includes(file) ? file : '../public/' + file;
    ui.set('/connect/' + file, {
      mime: file.endsWith('html') ? 'text/html; charset=utf-8' : 'text/javascript',
      data: readFileSync(new URL(path, import.meta.url)),
    });
  }
  // Only trusted static build artifacts are cacheable. Never cache the
  // account/session API, entry HTML, signaling, or any host response.
  const assets = new Map<string, { etag: string; gzip?: Buffer }>();
  return createServer(async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    if (req.headers.host !== port()) return res.writeHead(403).end();
    if (handle) {
      try {
        if (await handle(req, res)) return;
      } catch {
        return res.writeHead(503).end('Service unavailable');
      }
    }
    if (req.method !== 'GET') return res.writeHead(405).end();
    const path = req.url!.split('?')[0];
    if (path === '/favicon.ico') return res.writeHead(204).end();
    if (path === '/connect') return res.writeHead(302, { location: '/connect/devices.html' }).end();
    const item = ui.get(path);
    if (!item) return res.writeHead(404).end();
    if (!item.mime.startsWith('text/html')) {
      let asset = assets.get(path);
      if (!asset) {
        asset = { etag: 'W/"' + createHash('sha256').update(item.data).digest('base64url') + '"' };
        assets.set(path, asset);
      }
      res.setHeader(
        'cache-control',
        path.startsWith('/_next/static/') ? 'private, max-age=31536000, immutable' : 'private, no-cache'
      );
      res.setHeader('etag', asset.etag);
      res.setHeader('vary', 'Accept-Encoding');
      if (req.headers['if-none-match'] === asset.etag) return res.writeHead(304).end();
      if (
        item.data.length >= 512 &&
        item.mime.startsWith('text/') &&
        /(?:^|,)\s*gzip\s*(?:,|$)/i.test(req.headers['accept-encoding'] ?? '')
      ) {
        asset.gzip ??= gzipSync(item.data);
        return res.writeHead(200, { 'content-type': item.mime, 'content-encoding': 'gzip' }).end(asset.gzip);
      }
    }
    res.writeHead(200, { 'content-type': item.mime }).end(item.data);
  });
}

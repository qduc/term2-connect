import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';

export type Shell = Map<string, { mime: string; data: Buffer }>;
export function browserServer(ui: Shell, port: () => string) {
  for (const file of ['channel.js', 'link.js', 'session.js', 'browser.js', 'bootstrap.js', 'devices.html']) {
    const path = ['channel.js', 'link.js', 'session.js'].includes(file) ? file : '../public/' + file;
    ui.set('/connect/' + file, {
      mime: file.endsWith('html') ? 'text/html; charset=utf-8' : 'text/javascript',
      data: readFileSync(new URL(path, import.meta.url)),
    });
  }
  return createServer((req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    if (req.headers.host !== port() || req.method !== 'GET') return res.writeHead(403).end();
    const path = req.url!.split('?')[0];
    if (path === '/favicon.ico') return res.writeHead(204).end();
    if (path === '/connect') return res.writeHead(302, { location: '/connect/devices.html' }).end();
    const item = ui.get(path);
    if (!item) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': item.mime }).end(item.data);
  });
}

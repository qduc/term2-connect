import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { resolve, join, dirname, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';

export function term2Dist() {
  if (process.env.TERM2_DIST) return resolve(process.env.TERM2_DIST);
  const sibling = fileURLToPath(new URL('../../term2/dist/', import.meta.url));
  if (existsSync(join(sibling, 'web.js'))) return sibling;
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir.startsWith('/')) continue;
    for (const name of ['term2', 'term2-web']) {
      const launcher = join(dir, name);
      if (!existsSync(launcher)) continue;
      const dist = dirname(realpathSync(launcher));
      if (existsSync(join(dist, 'web.js')) && existsSync(join(dist, 'cli.js'))) return dist;
    }
  }
  throw Error('Install @qduc/term2 or set TERM2_DIST to the trusted distribution directory');
}

// Render the trusted installed UI once, without gateway keys. A registered host must
// never get to supply scripts to the origin holding all the browser's device keys.
export async function prepareUI() {
  const dist = term2Dist();
  const cwd = join(dist, 'web-client');
  const root = join(cwd, '.next', 'static');
  if (!existsSync(join(cwd, '.next', 'BUILD_ID')))
    throw Error('Build the Term2 web UI or set TERM2_DIST to the trusted distribution directory');
  const next = createRequire(join(dist, 'web.js')).resolve('next/dist/bin/next');
  const child = spawn(process.execPath, [next, 'start', '--hostname', '127.0.0.1', '--port', '0'], {
    cwd,
    env: {
      PATH: process.env.PATH,
      NEXT_TELEMETRY_DISABLED: '1',
      NODE_ENV: 'production',
      TERM2_WEB_ALLOW_WRITE: 'true',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
    timeout: 15000,
    killSignal: 'SIGKILL',
  });
  const exit = once(child, 'exit');
  try {
    let log = '',
      origin = '';
    const ready = new Promise<void>((resolve) =>
      child.stdout.on('data', (bytes) => {
        log += bytes;
        origin = log.match(/Local:\s+(http:\/\/127\.0\.0\.1:\d+)/)?.[1] ?? '';
        if (origin && log.includes('Ready in')) resolve();
      })
    );
    await Promise.race([ready, exit]);
    if (!origin || child.exitCode !== null || child.signalCode !== null)
      throw Error('Could not render Term2 UI');
    const res = await fetch(origin, { redirect: 'error', signal: AbortSignal.timeout(8000) });
    const html = await res.text();
    if (!res.ok || !html.includes('<head>') || !html.includes('/_next/static/'))
      throw Error('Incompatible Term2 UI build');
    const assets = new Map<string, { mime: string; data: Buffer }>();
    const explicit = html.includes('name="term2-transport" content="request-v1"');
    const shell = html
      .replace('<html', '<html data-term2-remote=""')
      .replace(
        '<head>',
        `<head><script src="/connect/bootstrap.js"${explicit ? ' data-transport="request-v1"' : ''}></script>`
      );
    assets.set('/', { mime: 'text/html; charset=utf-8', data: Buffer.from(shell) });
    const mime: Record<string, string> = {
      js: 'text/javascript',
      css: 'text/css',
      woff2: 'font/woff2',
      ico: 'image/x-icon',
    };
    for (const path of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
      const type = mime[path.split('.').at(-1)!];
      if (typeof type === 'string')
        assets.set('/_next/static/' + path, { mime: type, data: readFileSync(join(root, path)) });
    }
    return assets;
  } finally {
    child.kill();
    await exit;
  }
}

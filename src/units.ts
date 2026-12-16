import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

// Generate only. The owner chooses when to hand their existing daemon to systemd.
export function installUnits(target?: string) {
  if (process.platform !== 'linux') throw Error('The preview supports Linux user services only');
  const base = resolve(target ?? join(homedir(), '.config/systemd/user'));
  const dist = resolve(
    process.env.TERM2_DIST ?? fileURLToPath(new URL('../../term2/dist/', import.meta.url))
  );
  const node = process.execPath,
    cli = fileURLToPath(new URL('./cli.ts', import.meta.url));
  const web = join(dist, 'web.js'),
    daemon = join(dist, 'cli.js');
  for (const path of [node, cli, web, daemon]) {
    if (!existsSync(path) || !/^[a-zA-Z0-9_./+-]+$/.test(path))
      throw Error(`Missing or unsupported service path: ${path}`);
  }
  const units = [
    { name: 'term2-daemon', command: `${node} ${daemon} daemon start` },
    {
      name: 'term2-web',
      command: `${node} ${web} --port 8787`,
      after: 'term2-daemon',
      pre: `${node} ${daemon} daemon status`,
    },
    {
      name: 'term2-connect',
      command: `${node} ${cli} serve 8788`,
      after: 'term2-web',
      env: `TERM2_DIST=${dist}`,
    },
  ];
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const files = units.map((u) => join(base, u.name + '.service'));
  if (files.some((f) => existsSync(f)))
    throw Error('Refusing to replace existing units. Stage into a new directory instead.');
  for (const [i, u] of units.entries()) {
    const lines = [
      '[Unit]',
      `Description=${u.name} (Term2 local preview)`,
      ...(u.after ? [`Wants=${u.after}.service`, `After=${u.after}.service`] : []),
      'StartLimitIntervalSec=60',
      'StartLimitBurst=8',
      '',
      '[Service]',
      'Type=simple',
      'WorkingDirectory=%h',
      `Environment=PATH=${dirname(node)}:%h/.local/bin:/usr/local/bin:/usr/bin:/bin`,
      ...(u.env ? [`Environment=${u.env}`] : []),
      ...(u.pre ? [`ExecStartPre=${u.pre}`] : []),
      `ExecStart=${u.command}`,
      'Restart=on-failure',
      'RestartSec=3',
      'TimeoutStopSec=90',
      'UMask=0077',
      '',
      '[Install]',
      'WantedBy=default.target',
      '',
    ];
    writeFileSync(files[i], lines.join('\n'), { mode: 0o600, flag: 'wx' });
  }
  return files;
}

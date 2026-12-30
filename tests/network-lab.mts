// Shared by the two Linux namespace journeys. The host runs this process,
// PID 1 owns the isolated WAN, and Chromium runs behind the second router.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { writeFile, readFile } from 'node:fs/promises';
import { createHash, X509Certificate } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chromium } from 'playwright';

const root = process.env.TERM2_TEST_LAB!;
export const networkOrigin = 'https://203.0.113.10';
// Use the same distribution for the CLI, gateway and trusted browser UI.
// The isolated test environment preserves the launcher but drops TERM2_DIST.
export const dist = process.env.TERM2_WEB_FLOW_LAUNCHER
  ? dirname(resolve(process.env.TERM2_WEB_FLOW_LAUNCHER))
  : resolve('../term2/dist');

export async function control(request: string) {
  await writeFile(join(root, 'io/request'), request + '\n');
  return readFile(join(root, 'io/result'), 'utf8');
}
export async function counters() {
  const output = await control('counters');
  return Object.fromEntries(
    [...output.matchAll(/^\s*\d+\s+(\d+).*?\/\* (\w+) \*\//gm)].map(([, bytes, key]) => [key, Number(bytes)])
  );
}

export async function launchNetworkBrowser(cleanup: (callback: () => void) => void) {
  assert.ok(root && process.env.TERM2_TEST_BROWSER_NETNS, 'Run via tests/network.sh');
  const cert = join(root, 'cert');
  const spki = new X509Certificate(readFileSync(cert)).publicKey.export({ type: 'spki', format: 'der' });
  const pin = createHash('sha256').update(spki).digest('base64');
  const edge = spawn('nsenter', ['-t', '1', '-n', process.execPath, 'tests/network-edge.mts'], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  cleanup(() => {
    edge.stdin!.end();
  });
  await Promise.race([
    once(edge.stdout!, 'data'),
    once(edge, 'exit').then(() => {
      throw Error('Coordinator stopped');
    }),
  ]);
  return chromium.launch({
    executablePath: resolve('tests/net-browser.sh'),
    env: { ...process.env, TERM2_TEST_CHROMIUM: chromium.executablePath() },
    args: ['--ignore-certificate-errors-spki-list=' + pin],
  });
}

import '../../term2/tests/helpers/isolate-test-env.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { launchWebApp, type ModelStep } from '../../term2/tests/web-client/browser/launch.ts';
import { ownerCode } from '../src/owner.ts';
import { platform } from '../src/platform.ts';
import { meterPage, type Visit } from './agent-meter.mts';
import { control, counters, dist, launchNetworkBrowser, networkOrigin } from './network-lab.mts';
import type { World } from '../../term2/tests/helpers/loopback-chat-world.ts';
import {
  continueInTerminal,
  fromTerminal,
  terminalAnswer,
  retryPrompt,
  latePrompt,
  lateAnswer,
  followup,
  followupAnswer,
  whileAway,
  awayAnswer,
  retryFollowup,
} from './agent-continuity.mts';

const prompt = 'Review the sample files';
const answer = 'Review complete. All 200 files were read.';
const gated = 50;
const marker = 'WORKSTATION_OUTPUT_';
const file = (n: number) => (Math.floor(n / 2) === gated ? 'review-' : 'private-input-') + n;
const command = (n: number) => `cat ${file(2 * n)} ${file(2 * n + 1)}`;
const call = (n: number) => ({
  tool: 'shell',
  args: {
    command: command(n),
    ...(n === 0 ? { description: 'Read the first pair of samples' } : {}),
    max_output_length: 512,
    ...(n === gated ? { sandbox: 'unsandboxed' } : {}),
  },
});

function workload() {
  const files: Record<string, string> = {};
  for (let i = 0; i < 200; i++) {
    const tag = `${marker}${i}_`;
    files[file(i)] =
      tag +
      randomBytes(187500)
        .toString('base64url')
        .slice(2 * tag.length) +
      tag;
  }
  // The double indexes by tool results, not by model requests. Pair the
  // ordinary calls to stay below the product's 100-model-turn check-in.
  const steps: ModelStep[] = [];
  for (let n = 0; n < 100; ) {
    const paired = n !== gated && n !== gated + 1;
    steps[n] = {
      call: call(n),
      calls: paired ? [call(n + 1)] : [],
      hold: String(n),
      reasoning: 'INTERNAL_REVIEW_NOTES',
    };
    n += paired ? 2 : 1;
  }
  steps[100] = { text: answer, holdBefore: '100' };
  return { files, steps };
}

// Validate the actual full-output files while the disposable host is still
// running. Count only stdout, excluding command headers and truncation notes.
async function checkOutputs(directory: string, files: Record<string, string>, count: number) {
  const remaining = new Map(Array.from({ length: count }, (_, i) => [command(i), i]));
  let total = 0;
  for (const name of await readdir(directory)) {
    const artifact = await readFile(join(directory, name), 'utf8');
    const index = remaining.get(artifact.split('\n', 1)[0].slice('Command: '.length));
    assert.ok(index !== undefined, 'Unexpected, premature or repeated command');
    remaining.delete(command(index));
    assert.ok(artifact.includes('\nStatus: exit 0\n'), `Tool ${index} failed`);
    const output = artifact.split('\nSTDOUT:\n')[1]?.split('\n\nSTDERR:\n')[0];
    assert.ok(output === files[file(2 * index)] + files[file(2 * index + 1)], `Output ${index} differs`);
    total += Buffer.byteLength(output);
  }
  assert.equal(remaining.size, 0, 'Missing workstation output');
  assert.equal(total, count * 500000);
  return total;
}

const minutes = Number(process.env.TERM2_TEST_AGENT_MINUTES ?? 0);
assert.ok(minutes === 0 || minutes === 30, 'Use 0 or 30 minutes');
const duration = minutes * 60000;
const watch = process.env.TERM2_TEST_AGENT_WATCH === '1';
const routed = process.env.TERM2_TEST_AGENT_NAT === '1';
const idleMs = routed && process.env.TERM2_TEST_SOAK === '1' ? 300000 : 0;

test(
  watch
    ? 'remote agent completes 100 tools with the browser attached'
    : 'remote agent completes 100 tools across three encrypted visits',
  { timeout: idleMs + duration + 240000 },
  async (t) => {
    const cleanup = new AsyncDisposableStack();
    t.after(() => cleanup.disposeAsync());
    const directory = routed ? process.env.TERM2_TEST_LAB! : await mkdtemp(join(tmpdir(), 't2agent-'));
    if (!routed) cleanup.defer(() => rm(directory, { force: true, recursive: true }));
    const bundle = join(directory, 'ui.json');
    const port = (minutes ? 18899 : 18898) + (watch ? 2 : 0);
    const origin = routed ? networkOrigin : 'http://127.0.0.1:' + port;
    const run = promisify(execFile);
    await run(process.execPath, ['src/export-ui.ts', bundle], {
      timeout: 20000,
      env: { ...process.env, TERM2_DIST: dist },
    });
    if (!routed) {
      const edge = await platform({ origin, port, directory, bundle, relay: true });
      cleanup.defer(() => edge.close());
    }
    const browser = routed ? await launchNetworkBrowser((fn) => cleanup.defer(fn)) : await chromium.launch();
    cleanup.defer(() => browser.close());
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
    context.setDefaultTimeout(routed ? 35000 : 20000);
    const admin = await context.newPage();
    await admin.goto(origin + '/account');
    await admin.getByLabel('One-time owner code').fill(ownerCode(directory));
    await admin.getByRole('button', { name: 'Sign in', exact: true }).click();
    await admin.locator('#device-code').waitFor();
    const { files, steps } = workload();
    let outputs!: string;
    let localWorld!: World;
    const app = await launchWebApp({
      files: {
        ...files,
        '.agents/skills/condense/SKILL.md':
          '---\nname: condense\ndescription: Shorten the answer.\n---\nUse one sentence.\n',
      },
      scripts: {
        [prompt]: steps,
        [fromTerminal]: [{ text: terminalAnswer, holdBefore: 'terminal-answer' }],
        [latePrompt]: [{ text: lateAnswer }],
        [retryPrompt]: [
          { error: { status: 400, message: 'Retry this request' } },
          { text: 'This retry should have stopped.', holdBefore: 'terminal-retry' },
        ],
        [followup]: [{ text: followupAnswer }],
        [whileAway]: [{ text: awayAnswer }],
      },
      prepareWorld(world) {
        localWorld = world;
        outputs = join(world.scratch, 'tool-output');
      },
      async enroll(env) {
        if (routed) env.NODE_EXTRA_CA_CERTS = join(directory, 'cert');
        const login = run(
          process.execPath,
          [join(dist, 'cli.js'), '--login-connect', '--origin', origin, '--name', 'laptop'],
          {
            env,
            timeout: 15000,
          }
        );
        const [message] = await Promise.race([
          once(login.child.stdout!, 'data'),
          login.then(() => {
            throw Error('No enrollment code');
          }),
        ]);
        const code = message.toString().match(/enter code (\w+)/)?.[1];
        assert.ok(code);
        await admin.locator('#device-code').fill(code);
        await admin.getByText('Preview', { exact: true }).click();
        await admin.getByText('Computer: laptop').waitFor();
        await admin.locator('#confirm-trust').click();
        await login;
      },
    });
    cleanup.defer(() => app.close());
    await admin.close();
    // Only the owner can reach the local server when the phone is behind its own NAT.
    const owner = routed ? await chromium.launch() : browser;
    if (routed) cleanup.defer(() => owner.close());
    const local = await owner.newPage();
    await local.goto(app.origin);
    for (const name of ['Add folder', 'Open ' + app.workspaceName, 'Add ' + app.workspaceName])
      await local.getByRole('button', { name, exact: true }).click();
    await local.getByRole('heading', { name: 'New chat' }).waitFor();
    await local.close();

    if (routed) {
      assert.equal((await control('https')).trim(), 'ok');
      if (idleMs) {
        // Let the closed account page's HTTP connections drain. Reading
        // counters resets them, separating presence from the first chat.
        assert.equal(context.pages().length, 0);
        await delay(10000);
        await counters();
        const start = performance.now();
        await delay(idleMs);
        const ipBytes = await counters();
        console.log(
          'Idle workstation',
          JSON.stringify({ ms: Math.round(performance.now() - start), ipBytes })
        );
        assert.ok(ipBytes.httpsIn > 0 && ipBytes.httpsOut > 0);
        assert.ok(!ipBytes.peer && !ipBytes.udpOut && !ipBytes.tcpOut);
      } else await counters();
    } else {
      await context.routeWebSocket(
        (url) => url.pathname === '/connect/signal' && !url.searchParams.has('path'),
        (socket) => socket.close({ code: 4002 })
      );
    }
    const openTimes: number[] = [];
    async function visit(session?: string) {
      const page = await context.newPage();
      const measure = await meterPage(page, {
        prompt,
        answer,
        privateText: [
          marker,
          'private-input-',
          'INTERNAL_REVIEW_NOTES',
          'tool-output/',
          'Full output saved to',
        ],
      });
      await page.goto(origin + '/account');
      const openedAt = performance.now();
      await page.getByRole('link', { name: 'Open', exact: true }).click();
      await page.locator('html[data-link-state="connected"]').waitFor();
      await page.getByRole('textbox', { name: 'Message' }).waitFor();
      assert.equal(await page.evaluate(() => window.__TERM2_REMOTE_STATE__?.path), 'websocket');
      openTimes.push(Math.round(performance.now() - openedAt));
      if (session) {
        await page.getByRole('button', { name: 'Open chat history' }).click();
        await page
          .getByRole('region', { name: 'Chats and folders' })
          .getByRole('button', { name: prompt })
          .click();
        await page.waitForURL((url) => url.searchParams.get('agentSession') === session);
      }
      return { page, measure };
    }

    const first = await visit();
    await first.page.getByRole('textbox', { name: 'Message' }).fill(prompt);
    await first.page.getByRole('button', { name: 'Send message' }).click();
    await first.page.waitForURL((url) => !!url.searchParams.get('agentSession'));
    const session = new URL(first.page.url()).searchParams.get('agentSession')!;
    async function waitForStatus(expected: string) {
      const signal = AbortSignal.timeout(20000);
      for (;;) {
        const response = await fetch(app.origin + '/api/agent/sessions?limit=20', { signal });
        assert.ok(response.ok);
        const { sessions } = await response.json();
        assert.equal(sessions.length, 1);
        assert.equal(sessions[0].id, session);
        if (sessions[0].status === expected) return;
        await delay(250, undefined, { signal });
      }
    }

    const visits: Visit[] = [];
    let sawProgress = false;
    const start = performance.now();
    for (const [n, step] of steps.entries()) {
      if (!step) continue;
      await Promise.race([
        app.model.held(String(n)),
        delay(30000, undefined, { ref: false }).then(() => {
          throw Error(`Provider did not reach step ${n}`);
        }),
      ]);
      if (n === 2) {
        await checkOutputs(outputs, files, n);
        await first.page.getByRole('button', { name: 'Stop agent turn' }).waitFor();
        // Use the same observation window on old and new builds. Include
        // a full activity sampling period before checking visible progress.
        await first.page.waitForTimeout(5000);
        sawProgress = await first.page
          .getByText(/\b2 tools finished\b/i)
          .first()
          .isVisible();
        if (!watch) visits.push(await first.measure('close'));
      }
      // Release the last pair at 30 minutes. Accelerated runs use identical
      // gates and product timeouts, skipping only the synthetic provider latency.
      const wait = start + (duration * n) / 98 - performance.now();
      if (n < 100 && wait > 0) await delay(Math.ceil(wait));
      if (minutes && n % 10 === 0)
        console.log(`Reached ${n} of 100 tools after ${Math.round((performance.now() - start) / 1000)}s`);
      app.model.release(String(n));
      if (n === gated) {
        await waitForStatus('awaiting_interaction');
        const second = watch ? first : await visit(session);
        const approval = second.page.getByRole('region', { name: 'Run this command?' });
        await approval.waitFor();
        assert.doesNotMatch(await second.page.locator('body').innerText(), /\b1 running\b/);
        assert.ok((await approval.innerText()).includes(command(gated)));
        await checkOutputs(outputs, files, gated);
        await approval.getByRole('button', { name: 'Run unsandboxed once' }).click();
        await approval.waitFor({ state: 'hidden' });
        if (!watch) visits.push(await second.measure('close'));
      }
    }
    await waitForStatus('idle');
    const localBytes = await checkOutputs(outputs, files, 100);
    const elapsedMs = Math.round(performance.now() - start);
    assert.ok(elapsedMs >= duration);
    const third = watch ? first : await visit(session);
    await third.page.getByText(answer, { exact: true }).waitFor();
    await third.page.getByRole('button', { name: 'Send message' }).waitFor();
    assert.equal(await third.page.getByRole('region', { name: 'Run this command?' }).count(), 0);
    visits.push(await third.measure('snapshot'));
    const requests = app.model.turn(prompt);
    assert.equal(app.model.unscripted().length, 0);
    assert.equal(requests.length, steps.filter(Boolean).length);
    const results = requests.at(-1)!.messages.filter((message) => message.role === 'tool');
    assert.equal(results.length, 100);
    assert.ok(
      results.every((result) => String(result.content).includes(marker)),
      'Tool output missing canaries'
    );
    const encrypted = visits.reduce((sum, { wire }) => sum + wire.sent + wire.received, 0);
    if (routed) {
      const ipBytes = await counters();
      console.log('Network', JSON.stringify({ openTimes, ipBytes }));
      assert.ok(ipBytes.httpsIn > 0 && ipBytes.httpsOut > 0 && ipBytes.filtered > 0);
      assert.ok(!ipBytes.peer && !ipBytes.udpOut && !ipBytes.tcpOut);
    }
    console.log('Remote agent', JSON.stringify({ elapsedMs, localBytes, encrypted, sawProgress, visits }));
    const counts = (kind: string) => visits.map(({ responses }) => responses[kind]?.requests ?? 0);
    assert.deepEqual(counts('create'), watch ? [1] : [1, 0, 0]);
    assert.deepEqual(counts('send'), watch ? [1] : [1, 0, 0]);
    assert.deepEqual(counts('decision'), watch ? [1] : [0, 1, 0]);
    assert.deepEqual(counts('otherWrite'), watch ? [0] : [0, 0, 0]);
    assert.deepEqual(counts('detail'), watch ? [0] : [0, 0, 0]);
    for (const visit of visits) {
      assert.ok(!visit.disclosed, 'A private tool, reasoning or output marker reached the remote browser');
      assert.ok(visit.responses.agentView?.bytes > 0 && !visit.responses.unexpectedView);
      assert.ok(visit.sawPrompt);
    }
    assert.ok(sawProgress, 'Missing completed tool count before leaving the first visit');
    assert.ok(visits.at(-1)!.sawAnswer);
    assert.ok(encrypted <= 256 * 1024, 'Agent journey exceeded the 256 KiB relay budget');

    // Explicit inspection is a separate opt-in, outside the measured journey. Opening
    // the index must not pull any step bodies or turn into a full transcript watch.
    const page = third.page;
    const activity = page.getByRole('button', { name: 'View activity' });
    await activity.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: 'Next page' }).waitFor();
    assert.equal(await dialog.getByRole('listitem').count(), 20);
    await dialog.getByText('Read the first pair of samples', { exact: true }).waitFor();
    await dialog.getByRole('button', { name: 'Next page' }).click();
    await dialog.getByRole('button', { name: /21.*shell/i }).waitFor();
    await dialog.getByRole('button', { name: 'Back', exact: true }).click();
    const firstStep = dialog.getByRole('listitem').first().getByRole('button');
    await firstStep.waitFor();
    assert.equal(await page.evaluate(() => window.agentMeter.disclosed), false);
    await firstStep.focus();
    await page.keyboard.press('Enter');
    await dialog.getByText(new RegExp(marker)).waitFor();
    assert.equal(await page.evaluate(() => window.agentMeter.disclosed), true);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.activeElement?.textContent === 'View activity');
    await continueInTerminal(page, localWorld, dist, app.workspaceName, session, answer, app.model);
    await retryFollowup(page);
    assert.equal(app.model.turn(fromTerminal).length, 1);
    assert.equal(app.model.turn(latePrompt).length, 1);
    assert.equal(app.model.turn(followup).length, 1);
    assert.equal(app.model.turn(whileAway).length, 1);
    assert.equal(app.model.unscripted().length, 0);
    await page.close();
  }
);

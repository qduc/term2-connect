import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { Page } from 'playwright';
import type { World } from '../../term2/tests/helpers/loopback-chat-world.ts';
import type { ModelDouble } from '../../term2/tests/web-client/browser/launch.ts';
import { spawnTerminal } from '../../term2/tests/helpers/terminal-e2e.ts';
import {
  HARNESS_IDLE_ENV,
  sendLine,
  waitForHarnessComposerValue,
  waitForHarnessIdleGeneration,
  waitForHarnessSettled,
} from '../../term2/tests/helpers/harness-waits.ts';

export const fromTerminal = 'What should I look at next?';
export const terminalAnswer = 'Start with the two reviewed files.';
export const retryPrompt = 'Double check the second file';
export const latePrompt = 'Which files were reviewed?';
export const lateAnswer = 'The sample files in this folder.';
export const followup = 'Give me the short version';
export const followupAnswer = 'All samples were present.';
export const whileAway = 'Was the last file read?';
export const awayAnswer = 'Yes, the last file was included.';

// This runs outside the measured visits. Resume through the installed CLI entrypoint in the
// disposable home, exercising the shared workstation conversation and the live phone view.
export async function continueInTerminal(
  page: Page,
  world: World,
  dist: string,
  workspace: string,
  session: string,
  answer: string,
  model: ModelDouble
) {
  const idle = join(world.home, 'input-idle');
  const tui = spawnTerminal(process.execPath, [join(dist, 'cli.js'), '--resume', session], {
    env: { ...world.env, [HARNESS_IDLE_ENV]: idle },
    cwd: join(world.home, workspace),
    cols: 140,
    rows: 48,
  });
  try {
    await tui.waitForOutput(answer, 20000);
    await waitForHarnessIdleGeneration(idle, { timeoutMs: 20000 });
    // Delay one real Stop until after its target finishes. The response must
    // explain the miss and leave the next turn under the user's control.
    await page.evaluate(() => {
      const send = window.__TERM2_TRANSPORT__;
      window.__TERM2_TRANSPORT__ = async (request) => {
        if (request.method !== 'POST' || !new URL(request.url).pathname.endsWith('/abort'))
          return send(request);
        window.__TERM2_TRANSPORT__ = send;
        await new Promise<void>((resolve) => {
          window.releaseStop = resolve;
        });
        return send(request);
      };
    });
    const stop = page.getByRole('button', { name: 'Stop agent turn' });
    await tui.write(fromTerminal);
    await waitForHarnessComposerValue(idle, fromTerminal, { timeoutMs: 10000 });
    await tui.write('\r');
    try {
      await page.getByText(fromTerminal, { exact: true }).waitFor();
      await stop.click();
      await page.waitForFunction(() => !!window.releaseStop);
    } finally {
      model.release('terminal-answer');
    }
    await tui.waitForOutput(terminalAnswer, 20000);
    await page.getByText(terminalAnswer, { exact: true }).waitFor();
    await page.getByRole('button', { name: 'View earlier activity' }).waitFor();
    // A retry reuses a user message and has no new row before the model replies.
    // Stop it from the phone while the workstation is waiting for the first token.
    await sendLine(tui, idle, retryPrompt);
    await tui.waitForOutput('/retry', 20000);
    await page.getByText(retryPrompt, { exact: true }).waitFor();
    await page
      .getByText(/^(Request failed|Couldn’t start a reply|Reply interrupted)/)
      .first()
      .waitFor();
    await stop.waitFor({ state: 'hidden' });
    // sendLine also waits for a slash command to finish. Stop must arrive before that.
    await tui.write('/retry turn');
    await waitForHarnessComposerValue(idle, '/retry turn', { timeoutMs: 10000 });
    await tui.write('\r');
    try {
      await Promise.race([
        model.held('terminal-retry'),
        new Promise((_, reject) => setTimeout(() => reject(Error('Retry did not start')), 20000).unref()),
      ]);
      await stop.waitFor();
      await page.evaluate(() => window.releaseStop!());
      const late = page.getByText(/That turn ended before Stop arrived/);
      await late.waitFor();
      assert.ok(await stop.isEnabled());
      await interruptStop(page);
      await stop.click();
      await late.waitFor({ state: 'hidden' });
      await page
        .getByText(/^Stopped/)
        .first()
        .waitFor();
      await stop.waitFor({ state: 'hidden' });
      await waitForHarnessSettled(idle, { timeoutMs: 10000 });
      assert.equal(model.turn(retryPrompt).length, 2);
    } finally {
      model.release('terminal-retry');
    }
    tui.write('\x03');
    await tui.waitForOutput('Press Ctrl+C again', 3000);
    tui.write('\x03');
    assert.equal((await tui.waitForExit(10000)).exitCode, 0);
  } finally {
    model.release('terminal-answer');
    tui.dispose();
  }
}

declare global {
  interface Window {
    __TERM2_TRANSPORT__: (request: Request) => Promise<Response>;
    releaseReceipt?: () => void;
    releaseStop?: () => void;
    stopAttempts: number;
    agentFaults: { attempts: string[]; releaseWrite?: () => void; admitted?: boolean };
  }
}

// Lose one Stop and reject the subsequent observation. A stale optimistic
// "Stopping" state must never conceal the failed refresh or repeat the write.
async function interruptStop(page: Page) {
  await page.evaluate(() => {
    const send = window.__TERM2_TRANSPORT__;
    window.stopAttempts = 0;
    let rejectRead = true;
    window.__TERM2_TRANSPORT__ = async (request) => {
      const url = new URL(request.url);
      if (request.method === 'POST' && url.pathname.endsWith('/abort')) {
        if (++window.stopAttempts === 1) throw new TypeError('Lost connection');
        window.__TERM2_TRANSPORT__ = send;
      } else if (
        rejectRead &&
        window.stopAttempts === 1 &&
        url.searchParams.get('format') === 'agent-view-v1'
      ) {
        rejectRead = false;
        return Response.json({ error: { message: 'Observation unavailable' } }, { status: 400 });
      }
      return send(request);
    };
  });
  const stop = page.getByRole('button', { name: 'Stop agent turn' });
  await stop.click();
  await page.getByText('Update Term2 on your computer.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Reload', exact: true }).click();
  await stop.waitFor();
  assert.equal(await page.evaluate(() => window.stopAttempts), 1);
}

// Exercise transport faults outside the measured journey. Keep the browser's real
// navigation and draft storage, including multiple visits to the same chat.
export async function retryFollowup(page: Page) {
  // A snapshot can include the whole answer while the HTTP receipt is still
  // in transit. Keep editing available, but never offer a button that drops
  // the next click while the previous submission still owns the composer.
  await page.evaluate(() => {
    const send = window.__TERM2_TRANSPORT__;
    window.__TERM2_TRANSPORT__ = async (request) => {
      if (request.method !== 'POST' || !new URL(request.url).pathname.endsWith('/messages'))
        return send(request);
      window.__TERM2_TRANSPORT__ = send;
      const response = await send(request);
      const body = await response.arrayBuffer();
      await new Promise<void>((resolve) => {
        window.releaseReceipt = resolve;
      });
      return new Response(body, { status: response.status, headers: response.headers });
    };
  });
  const composer = page.getByRole('textbox', { name: 'Message' });
  const submit = page.getByRole('button', { name: 'Send message' });
  await composer.fill(latePrompt);
  await submit.click();
  await page.waitForFunction(() => !!window.releaseReceipt);
  await page.getByText(lateAnswer, { exact: true }).waitFor();
  await composer.fill(followup);
  assert.ok(await submit.isDisabled(), 'Send looked available before the previous receipt arrived');
  await page.getByRole('button', { name: 'Add to message and session commands' }).click();
  await page.getByRole('menuitem', { name: 'Use a skill…' }).click();
  await page
    .getByRole('dialog', { name: 'Choose a skill' })
    .getByRole('button', { name: /condense/ })
    .click();
  const skill = page.getByText('Skill: condense', { exact: true });
  await skill.waitFor();
  const retry = page.getByRole('button', { name: 'Retry delivery' });
  const session = new URL(page.url()).searchParams.get('agentSession');
  assert.ok(session);
  const newChat = async () => {
    await page.getByRole('button', { name: 'New chat', exact: true }).click();
    await page.waitForURL((url) => !url.searchParams.has('agentSession'));
    await retry.waitFor({ state: 'hidden' });
    assert.equal(await composer.inputValue(), '');
  };
  // A new attachment can see acceptance while the previous attachment's
  // HTTP response is still outstanding. It must be able to submit new work.
  await newChat();
  await page.goBack();
  await page.waitForURL((url) => url.searchParams.get('agentSession') === session);
  await page.getByText(lateAnswer, { exact: true }).waitFor();
  assert.equal(await composer.inputValue(), followup);
  await skill.waitFor();
  await page.getByRole('button', { name: 'Remove skill' }).click();

  await page.evaluate(() => {
    const send = window.__TERM2_TRANSPORT__;
    window.agentFaults = { attempts: [] };
    const faults = window.agentFaults;
    window.__TERM2_TRANSPORT__ = async (request) => {
      if (request.method === 'POST' && new URL(request.url).pathname.endsWith('/messages')) {
        faults.attempts.push(await request.clone().text());
        if (faults.attempts.length === 2) return send(request);
        if (faults.attempts.length === 3) {
          await new Promise<void>((resolve) => {
            faults.releaseWrite = resolve;
          });
          const response = await send(request);
          await response.text();
          faults.admitted = response.ok;
        }
        throw new TypeError('Lost connection');
      }
      return send(request);
    };
  });
  await submit.click();
  const attempts = () => page.evaluate(() => window.agentFaults.attempts);
  await page.waitForFunction(() => window.agentFaults.attempts.length === 1);
  await page.evaluate(() => window.releaseReceipt!());
  await retry.waitFor();
  assert.equal((await attempts()).length, 1);
  await newChat();
  await page.goBack();
  await page.waitForURL((url) => url.searchParams.get('agentSession') === session);
  await page.getByText(terminalAnswer, { exact: true }).waitFor();
  await retry.waitFor();
  assert.equal((await attempts()).length, 1);
  await retry.click();
  await page.getByText(followupAnswer, { exact: true }).waitFor();
  const sent = await attempts();
  assert.equal(sent.length, 2);
  assert.ok(JSON.parse(sent[0]).clientRequestId);
  assert.equal(sent[0], sent[1]);
  await retry.waitFor({ state: 'hidden' });

  // Visit another chat before admission. A lost receipt must not leave a stale
  // prompt behind in storage after the stream confirms admission on return.
  await composer.fill(whileAway);
  await page.getByRole('button', { name: 'Send message' }).click();
  await page.waitForFunction(() => !!window.agentFaults.releaseWrite);
  await newChat();
  await page.evaluate(() => window.agentFaults.releaseWrite!());
  await page.waitForFunction(() => window.agentFaults.admitted);
  for (let i = 0; i < 2; i++) {
    if (i) await newChat();
    await page.goBack();
    await page.getByText(awayAnswer, { exact: true }).waitFor();
    await retry.waitFor({ state: 'hidden' });
    assert.equal(await composer.inputValue(), '');
    assert.equal((await attempts()).length, 3);
  }

  // Move a lost delivery back to the composer without another write.
  const draft = 'Recheck that number before sending';
  await composer.fill(draft);
  await page.getByRole('button', { name: 'Send message' }).click();
  await retry.waitFor();
  await page.getByRole('button', { name: 'Return to draft' }).focus();
  await page.keyboard.press('Enter');
  await retry.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.activeElement?.tagName === 'TEXTAREA');
  assert.equal(await composer.inputValue(), draft);
  assert.equal((await attempts()).length, 4);

  // An uncertain first send in a new chat belongs only to that chat.
  await newChat();
  await composer.fill('For this session only');
  await page.getByRole('button', { name: 'Send message' }).click();
  await retry.waitFor();
  await newChat();
  assert.equal((await attempts()).length, 5);
}

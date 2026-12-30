import assert from 'node:assert/strict';
import type { Page } from 'playwright';

type Meter = {
  responses: Record<string, { requests: number; bytes: number }>;
  disclosed: boolean;
  sawPrompt: boolean;
  sawAnswer: boolean;
};

export type Visit = Meter & { wire: { sent: number; received: number } };

declare global {
  interface Window {
    __TERM2_REMOTE_STATE__?: { path?: string };
    agentMeter: Meter;
    observeAgentRequest: (request: Request, body?: string) => (bytes: Uint8Array) => void;
  }
}

// Runs inside the receiving browser. Keep an independent tail for every response:
// SSE events can straddle chunks, and list and session streams are interleaved.
function install({ privateText, prompt, answer }: { privateText: string[]; prompt: string; answer: string }) {
  const meter: Meter = { responses: {}, disclosed: false, sawPrompt: false, sawAnswer: false };
  window.agentMeter = meter;
  window.observeAgentRequest = (request, body) => {
    const { pathname, searchParams } = new URL(request.url);
    let kind = 'other';
    if (request.method === 'POST') {
      if (pathname.endsWith('/sessions')) kind = 'create';
      else if (pathname.endsWith('/messages')) kind = 'send';
      else if (pathname.includes('/interactions/')) kind = 'decision';
      else if (pathname.endsWith('/config') && body === '{}') kind = 'configDiscovery';
      else kind = 'otherWrite';
    } else if (/\/sessions\/[^/]+\/events$/.test(pathname)) {
      const format = searchParams.get('format');
      kind =
        format === 'agent-view-v1' ? 'agentView' : format === 'agent-detail-v1' ? 'detail' : 'unexpectedView';
    } else if (pathname.endsWith('/sessions/events')) kind = 'listStream';
    else if (pathname.endsWith('/sessions')) kind = 'list';
    else if (pathname.includes('/sessions/')) kind = 'detail';
    else if (pathname.includes('/workspaces')) kind = 'workspace';
    else if (pathname.endsWith('/models')) kind = 'models';
    else if (pathname.endsWith('/settings')) kind = 'settings';
    else if (pathname.endsWith('/skills')) kind = 'skills';
    const count = (meter.responses[kind] ??= { requests: 0, bytes: 0 });
    count.requests++;
    const decoder = new TextDecoder();
    let tail = '';
    return (bytes) => {
      count.bytes += bytes.byteLength;
      const text = tail + decoder.decode(bytes, { stream: true });
      meter.disclosed ||= privateText.some((marker) => text.includes(marker));
      if (kind === 'agentView') {
        meter.sawPrompt ||= text.includes(prompt);
        meter.sawAnswer ||= text.includes(answer);
      }
      tail = text.slice(-128);
    };
  };
}

export async function meterPage(page: Page, markers: Parameters<typeof install>[0]) {
  await page.addInitScript(install, markers);
  // Observe every decoded body at the common delivery point without teeing,
  // buffering or consuming the stream ahead of the real application.
  // Intercept only after Chromium receives this static script. route.fetch() would
  // issue the request from the workstation network, bypassing the browser router.
  const cdp = await page.context().newCDPSession(page);
  let observed = false;
  await cdp.send('Fetch.enable', {
    patterns: [{ urlPattern: '*/connect/session.js', requestStage: 'Response' }],
  });
  cdp.on('Fetch.requestPaused', async ({ requestId, responseStatusCode }) => {
    assert.equal(responseStatusCode, 200);
    const response = await cdp.send('Fetch.getResponseBody', { requestId });
    const source = response.base64Encoded ? Buffer.from(response.body, 'base64').toString() : response.body;
    const body = source
      .replace('const id = ++next;', '$& const observe = window.observeAgentRequest(req, body);')
      .replace('function deliver(bytes) {', '$& observe(bytes);');
    assert.ok(body.includes('observe(bytes);') && body.includes('window.observeAgentRequest(req, body)'));
    await cdp.send('Fetch.fulfillRequest', {
      requestId,
      responseCode: 200,
      responseHeaders: [
        { name: 'content-type', value: 'text/javascript' },
        { name: 'cache-control', value: 'no-store' },
      ],
      body: Buffer.from(body).toString('base64'),
    });
    observed = true;
  });
  const wire = { sent: 0, received: 0 };
  let bypass = false;
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.startsWith('/api/')) bypass = true;
  });
  page.on('websocket', (socket) => {
    // Account and negotiation messages use text. The encrypted relay sends
    // binary frames, including its acknowledgments and flow-control credits.
    socket.on('framesent', ({ payload }) => {
      if (typeof payload !== 'string') wire.sent += payload.length;
    });
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string') wire.received += payload.length;
    });
  });
  return async (action: 'close' | 'snapshot') => {
    // Include a one-second sidebar flush and the final credits. A running
    // turn may continue to publish progress even at a provider barrier.
    await page.waitForTimeout(1500);
    assert.ok(observed, 'Missing response instrumentation');
    assert.ok(!bypass, 'Browser bypassed the remote transport');
    assert.ok(wire.sent && wire.received, 'Missing encrypted traffic');
    const meter = await page.evaluate(() => window.agentMeter);
    if (action === 'close') await page.close();
    return { wire: { ...wire }, ...meter };
  };
}

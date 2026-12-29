import { pack, relayEvents, replay } from './pack.ts';
import { history } from './compact.js';
import { link } from './link.js';
import { permit, type RequestFrame } from './routes.ts';

// Never forward HTTP credentials, redirects, or arbitrary URLs. One credit per response
// chunk: an unread SSE response must neither grow without limit nor block other streams.
export function bridge(channel: import('./channel.js').OrderedChannel, origin: string, relayed = false) {
  type Transfer = { controller: AbortController; resume?: () => void };
  const active = new Map<number, Transfer>();
  let last = 0;
  const wire = link(channel, (frame) => {
    const id = frame.id;
    if (!Number.isSafeInteger(id) || id < 1) return wire.close();
    const current = active.get(id);
    if (frame.type === 'cancel') {
      current?.controller.abort();
      return;
    }
    if (frame.type === 'pull') {
      current?.resume?.();
      return;
    }
    if (frame.type !== 'request' || id <= last || active.size >= 32) return wire.close();
    last = id;
    const transfer = { controller: new AbortController() };
    active.set(id, transfer);
    void forward(frame, transfer)
      .catch(() => wire.close())
      .finally(() => active.delete(id));
  });
  channel.addEventListener('close', () => {
    for (const t of active.values()) t.controller.abort();
  });

  async function forward(req: RequestFrame, t: Transfer) {
    const { id } = req;
    if (!permit(req)) return wire.send({ type: 'error', id, status: 403 });
    // A healthy SSE stream may be idle for a long time. Bound header wait and
    // client credit instead of expiring a legitimate open subscription.
    const stalled = new AbortController();
    const timeout = setTimeout(() => stalled.abort(), 30000);
    const signal = AbortSignal.any([t.controller.signal, stalled.signal]);
    try {
      const response = await fetch(origin + req.path, {
        method: req.method,
        body: req.body,
        signal,
        redirect: 'error',
        headers: {
          origin,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
      });
      const headers = Object.fromEntries(
        [...response.headers].filter(([key]) => key === 'content-type' || key.startsWith('x-term2-'))
      );
      const events = headers['content-type']?.includes('text/event-stream');
      if (events) clearTimeout(timeout);
      await wire.send({ type: 'head', id, status: response.status, headers });
      if (response.body) {
        const compact = req.accept === 'deflate-v2' && id <= 0xffffffff;
        const decoder = new TextDecoder();
        let dictionary = new Uint8Array();
        async function chunk(bytes: Uint8Array, final = false, cached = false) {
          let frame;
          if (compact) {
            if (!bytes.length) return;
            frame = cached ? { type: 'reuse', id } : pack(id, bytes, dictionary);
            dictionary = history(dictionary, bytes);
          } else {
            const text = decoder.decode(bytes, { stream: !final });
            if (!text) return;
            frame = { type: 'chunk', id, text };
          }
          signal.throwIfAborted();
          let resume!: () => void;
          const credit = new Promise<void>((resolve) => {
            resume = resolve;
          });
          t.resume = resume;
          const waitForReader = setTimeout(() => stalled.abort(), 30000);
          signal.addEventListener('abort', resume, { once: true });
          try {
            await wire.send(frame);
            await credit;
            signal.throwIfAborted();
          } finally {
            clearTimeout(waitForReader);
            signal.removeEventListener('abort', resume);
            t.resume = undefined;
          }
        }
        const hint =
          compact && req.method === 'GET' && events && /[?&]after=\d+(&|$)/.test(req.path)
            ? req.resume
            : undefined;
        // The session list also changes repeatedly while a message streams.
        // It can refresh less often than the conversation itself.
        const list = req.path.split('?')[0] === '/api/agent/sessions/events';
        const body =
          relayed && events && compact ? relayEvents(response.body, list ? 1000 : 350) : response.body;
        for await (const bytes of replay(body, hint)) {
          if ('cached' in bytes) {
            await chunk(bytes.cached, false, true);
            continue;
          }
          for (let i = 0; i < bytes.length; i += 65536) await chunk(bytes.subarray(i, i + 65536));
        }
        await chunk(new Uint8Array(), true);
      }
      if (!signal.aborted) await wire.send({ type: 'end', id });
    } catch {
      if (!t.controller.signal.aborted)
        await wire.send({ type: 'error', id, status: stalled.signal.aborted ? 504 : 502 });
    } finally {
      clearTimeout(timeout);
    }
  }
}

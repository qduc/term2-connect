// @ts-check
import { byteChannel } from './channel.js';

/** Serialize concurrent HTTP exchanges onto the ordered byte channel, with a hard queue budget.
 * @param {RTCDataChannel} channel
 * @param {(frame:any)=>void} receive
 */
export function link(channel, receive) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const encoder = new TextEncoder();
  const wire = byteChannel(channel, (bytes) => receive(JSON.parse(decoder.decode(bytes))));
  let tail = Promise.resolve(),
    queued = 0,
    count = 0;
  /** @param {object} frame */
  async function send(frame) {
    const bytes = encoder.encode(JSON.stringify(frame));
    if (count >= 64 || queued + bytes.length > 8 * 1024 * 1024) {
      wire.close();
      throw Error('Control queue full');
    }
    queued += bytes.length;
    count++;
    const result = tail.then(() => wire.send(bytes));
    tail = result.catch(() => wire.close());
    try {
      await result;
    } finally {
      queued -= bytes.length;
      count--;
    }
  }
  return { send, close: wire.close };
}

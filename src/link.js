// @ts-check
import { byteChannel } from './channel.js';

/** Serialize concurrent HTTP exchanges onto the ordered byte channel, with a hard queue budget.
 * @param {import('./channel.js').OrderedChannel} channel
 * @param {(frame:any)=>void} receive
 */
export function link(channel, receive) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const encoder = new TextEncoder();
  if ('oncredit' in channel) channel.oncredit = (id) => receive({ type: 'pull', id });
  const wire = byteChannel(channel, (bytes) => {
    // A compact response starts with 1 or 2, never the opening brace of JSON.
    if (bytes[0] === 1 || bytes[0] === 2) {
      const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
      receive({
        type: 'compressed',
        delta: bytes[0] === 2,
        id: header.getUint32(1),
        size: header.getUint32(5),
        bytes: bytes.subarray(9),
      });
    } else receive(JSON.parse(decoder.decode(bytes)));
  });
  let tail = Promise.resolve(),
    queued = 0,
    count = 0;
  /** @param {object} frame
   * @param {()=>boolean} [admit] Recheck cancellation when the preceding ACK arrives.
   */
  async function send(frame, admit) {
    const bytes = frame instanceof Uint8Array ? frame : encoder.encode(JSON.stringify(frame));
    if (count >= 64 || queued + bytes.length > 8 * 1024 * 1024) {
      wire.close();
      throw Error('Control queue full');
    }
    queued += bytes.length;
    count++;
    const result = tail.then(() => {
      if (!admit || admit()) return wire.send(bytes);
    });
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

import { deflateRawSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import type { RequestFrame } from './routes.ts';
import { INITIAL, MAX_PREFIX } from './resume.js';

// A token at a time would spend a full encrypted record, ACK and credit on
// each few bytes. Forward the first event immediately after quiet, then group
// adjacent reads for a short interval. Never parse, drop or rewrite SSE events.
export async function* relayEvents(body: ReadableStream<Uint8Array>, interval: number) {
  const reader = body.getReader();
  let pending: ReturnType<typeof reader.read> | undefined;
  let deadline = 0;
  try {
    for (;;) {
      const first = await (pending ?? reader.read());
      pending = undefined;
      if (first.done) return;
      const parts = [first.value];
      let size = first.value.length;
      const wait = deadline - performance.now();
      if (wait > 0 && size < 65536) {
        let timer: NodeJS.Timeout;
        const flush = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, wait);
        });
        try {
          while (parts.length < 256 && size < 65536 && performance.now() < deadline) {
            // Keep one outstanding read if the timer wins. The next credit
            // consumes it, even if it arrived while the browser was busy.
            pending = reader.read();
            // If the upstream failed, deliver the prefix already read. The
            // next iteration awaits the original rejection and propagates it.
            const next = await Promise.race([pending, flush]).catch(() => undefined);
            if (!next || next.done || size + next.value.length > 65536) break;
            pending = undefined;
            parts.push(next.value);
            size += next.value.length;
          }
        } finally {
          clearTimeout(timer!);
        }
      }
      deadline = performance.now() + interval;
      yield parts.length === 1 ? first.value : Buffer.concat(parts, size);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

// Inspect only the first snapshot of a cursor replay. On a changed, short or
// fragmented opening, preserve each byte and fall back to regular delivery.
export async function* replay(body: AsyncIterable<Uint8Array>, hint: RequestFrame['resume']) {
  if (
    !hint ||
    !Number.isSafeInteger(hint.size) ||
    hint.size < 128 ||
    hint.size > MAX_PREFIX ||
    typeof hint.digest !== 'string' ||
    hint.digest.length !== 44
  ) {
    yield* body;
    return;
  }
  const prefix = Buffer.from(INITIAL + 'event: snapshot\nid: ');
  const buffer = Buffer.alloc(hint.size);
  let used = 0,
    sent = 0,
    decided = false;
  for await (const bytes of body) {
    if (decided) {
      yield bytes;
      continue;
    }
    const start = Math.max(INITIAL.length, used - 1);
    const n = Math.min(bytes.length, buffer.length - used);
    buffer.set(bytes.subarray(0, n), used);
    used += n;
    const seen = buffer.subarray(0, used);
    // The BFF may flush its opening comment before it has a snapshot.
    // Preserve the eager first byte even when the stream then goes idle.
    if (used === INITIAL.length && seen.equals(prefix.subarray(0, used))) {
      yield seen;
      sent = used;
      continue;
    }
    if (
      used < buffer.length &&
      prefix.subarray(0, used).equals(seen.subarray(0, prefix.length)) &&
      seen.indexOf('\n\n', start) < 0
    )
      continue;
    decided = true;
    if (used === buffer.length && createHash('sha256').update(seen).digest('base64') === hint.digest)
      yield { cached: seen.subarray(sent) };
    else if (used > sent) yield seen.subarray(sent);
    if (bytes.length > n) yield bytes.subarray(n);
  }
  if (!decided && used > sent) yield buffer.subarray(sent, used);
}

// DEFLATE can refer back only 32 KiB. A large assistant message can occur
// again in a later snapshot well beyond that window. Represent long matches
// against the previous response bytes as non-overlapping copies. Only the
// browser and the host see these instructions, never the relay.
function delta(bytes: Buffer, previous: Buffer) {
  const matches: { target: number; source: number; length: number }[] = [];
  let saved = 0,
    cursor = 0;
  for (let i = 0; i + 512 <= bytes.length && previous.length >= 512; ) {
    const source = previous.indexOf(bytes.subarray(i, i + 512));
    if (source < 0) {
      i += 512;
      continue;
    }
    let start = i;
    let from = source;
    while (start > cursor && from && bytes[start - 1] === previous[from - 1]) {
      start--;
      from--;
    }
    i += 512;
    while (i < bytes.length && from + i - start < previous.length && bytes[i] === previous[from + i - start])
      i++;
    matches.push({ target: start, source: from, length: i - start });
    saved += i - start;
    cursor = i;
  }
  if (!matches.length) return;
  // Count, then (output offset, dictionary offset, length minus one), then
  // literal bytes. Each match saves >=512 bytes and costs eight bytes.
  const data = Buffer.alloc(1 + 8 * matches.length + bytes.length - saved);
  data[0] = matches.length;
  let at = 1,
    pos = 1 + 8 * matches.length;
  cursor = 0;
  for (const { target, source, length } of matches) {
    data.writeUInt16BE(target, at);
    data.writeUInt32BE(source, at + 2);
    data.writeUInt16BE(length - 1, at + 6);
    at += 8;
    pos += bytes.copy(data, pos, cursor, target);
    cursor = target + length;
  }
  bytes.copy(data, pos, cursor);
  return data;
}

export function pack(id: number, bytes: Uint8Array, dictionary: Uint8Array) {
  const patch = delta(
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length),
    Buffer.from(dictionary.buffer, dictionary.byteOffset, dictionary.length)
  );
  const payload = deflateRawSync(patch ?? bytes, { dictionary: dictionary.subarray(-32768) });
  const frame = Buffer.alloc(9 + payload.length);
  frame[0] = patch ? 2 : 1;
  frame.writeUInt32BE(id, 1);
  frame.writeUInt32BE(bytes.length, 5);
  payload.copy(frame, 9);
  return frame;
}

// Keep the latest 32 KiB for DEFLATE. When the history fills, small updates
// rotate only that tail so a long run of tokens cannot evict a large snapshot
// from the copy table. Larger chunks advance the whole window. Encoder and
// decoder use the same chunk boundaries and never share state across streams.
export function history(previous, chunk) {
  const next = new Uint8Array(Math.min(256 * 1024, previous.length + chunk.length));
  const keep = Math.max(0, next.length - chunk.length);
  const held = chunk.length < 8192 && next.length === 256 * 1024 ? 224 * 1024 : 0;
  if (held) next.set(previous.subarray(0, held));
  if (keep > held) next.set(previous.subarray(held - keep), held);
  next.set(chunk.subarray(-next.length), keep);
  return next;
}

export function supported() {
  try {
    return !!new DecompressionStream('deflate-raw');
  } catch {
    return false;
  }
}

function restore(previous, patch, size) {
  const count = patch[0];
  const view = new DataView(patch.buffer, patch.byteOffset, patch.length);
  let pos = 1 + count * 8,
    cursor = 0;
  if (!count || pos > patch.length) throw Error('Bad copy table');
  const bytes = new Uint8Array(size);
  for (let i = 1; i < 1 + count * 8; i += 8) {
    const target = view.getUint16(i);
    const from = view.getUint32(i + 2);
    const length = view.getUint16(i + 6) + 1;
    const literals = target - cursor;
    if (
      literals < 0 ||
      pos + literals > patch.length ||
      target + length > size ||
      length < 512 ||
      from + length > previous.length
    )
      throw Error('Invalid copy');
    bytes.set(patch.subarray(pos, pos + literals), cursor);
    bytes.set(previous.subarray(from, from + length), target);
    pos += literals;
    cursor = target + length;
  }
  if (patch.length - pos !== size - cursor) throw Error('Invalid literals');
  bytes.set(patch.subarray(pos), cursor);
  return bytes;
}

export async function expand(previous, bytes, size, delta) {
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.length > 66000 ||
    !Number.isInteger(size) ||
    size < 1 ||
    size > 65536
  )
    throw Error('Invalid compact chunk');
  // DecompressionStream has no preset dictionary option. Feed its own last
  // bytes back as a local, non-final stored block (RFC 1951 section 3.2.4).
  const dictionary = previous.subarray(-32768);
  const n = dictionary.length;
  const prefix = new Uint8Array([0, n, n >>> 8, ~n, ~n >>> 8]);
  // Limit work per write so an invalid record cannot expand an entire
  // high-ratio 64 KiB stream before the reader checks its output budget.
  let cursor = 0;
  const input = new ReadableStream({
    start(controller) {
      controller.enqueue(prefix);
      if (n) controller.enqueue(dictionary);
    },
    pull(controller) {
      if (cursor === bytes.length) return controller.close();
      const end = Math.min(cursor + 1024, bytes.length);
      controller.enqueue(bytes.subarray(cursor, end));
      cursor = end;
    },
  });
  const reader = input.pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  const output = new Uint8Array(n + size);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.length > output.length) throw Error('Oversized compact chunk');
      output.set(value, offset);
      offset += value.length;
    }
    if (delta) return restore(previous, output.subarray(n, offset), size);
    if (offset !== output.length) throw Error('Short compact chunk');
    return output.subarray(n);
  } finally {
    await reader.cancel();
  }
}

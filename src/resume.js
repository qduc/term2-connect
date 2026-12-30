// Only the current page keeps a single bounded snapshot. A new attachment
// offers its digest inside the encrypted request. The host can substitute a
// reference only when the complete opening bytes are identical.
export const MAX_PREFIX = 512 * 1024;
export const INITIAL = ': connected\n\n';
const encoder = new TextEncoder();

export function snapshotCache() {
  let latest;
  return {
    clear() {
      latest = undefined;
    },
    async watch(url) {
      const params = new URLSearchParams(url.search);
      if (
        !/^\/api\/agent\/sessions\/[\w-]+\/events$/.test(url.pathname) ||
        params.get('format') !== 'direct-wire-v2'
      )
        return;
      const after = params.get('after');
      params.delete('after');
      const key = url.pathname + '?' + params;
      const prior = after && latest?.key === key && latest.id === after ? latest.bytes : undefined;
      let hint;
      if (prior) {
        const hash = await crypto.subtle.digest('SHA-256', prior);
        hint = { size: prior.length, digest: btoa(String.fromCharCode(...new Uint8Array(hash))) };
      }
      const decoder = new TextDecoder();
      let tail = '';
      return {
        prior,
        hint,
        observe(bytes) {
          const records = (tail + decoder.decode(bytes, { stream: true })).split('\n\n');
          tail = records.pop();
          if (tail.length > MAX_PREFIX) tail = tail.slice(-1);
          for (const record of records) {
            const id = /^event: snapshot\nid: (\d+)\ndata: /.exec(record)?.[1];
            if (!id) continue;
            const value = encoder.encode(INITIAL + record + '\n\n');
            latest = value.length <= MAX_PREFIX ? { key, id, bytes: value } : undefined;
          }
        },
      };
    },
  };
}

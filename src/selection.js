// A new path always means a fresh authenticated attachment. Never retry a
// request here. The application owns cursor recovery and mutation reconciliation.
export async function selectPath(paths, open, changed, ended) {
  const order = ['direct', 'turn', 'websocket'].filter((p) => p === 'direct' || paths.includes(p));
  let current,
    retiring,
    probe,
    timer,
    closed = false;
  let delay = 60000;
  function close(revoked = false, limited = false) {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    probe?.abort();
    current?.close();
    retiring?.close();
    ended(revoked, limited);
  }
  async function attempt(path, timeout, signal) {
    let link;
    const disconnected = (revoked, limited) => {
      if (link && link === current) close(revoked, limited);
    };
    link = await open(path, disconnected, {
      path,
      timeout,
      signal,
      fallback: !signal && path !== order.at(-1),
    });
    if (closed || signal?.aborted) {
      link.close();
      throw Error('Attachment closed');
    }
    return link;
  }
  function schedule() {
    if (closed || current.path === 'direct') return;
    timer = setTimeout(upgrade, delay + Math.floor((Math.random() * delay) / 5));
  }
  async function upgrade() {
    if (closed || probe || current.path === 'direct') return;
    clearTimeout(timer);
    probe = new AbortController();
    try {
      const direct = await attempt('direct', 10000, probe.signal);
      retiring = current;
      current = direct;
      changed(current.path);
      // New requests use the direct link. Let finite responses finish before
      // interrupting SSE so it can reopen from its last accepted cursor.
      await retiring.drain();
      retiring.close();
      retiring = undefined;
    } catch (error) {
      if (error.revoked) close(true);
      delay = Math.min(300000, delay * 2);
    } finally {
      probe = undefined;
      schedule();
    }
  }
  for (const [i, path] of order.entries()) {
    try {
      const timeout = i + 1 < order.length ? 8500 : path === 'websocket' ? 10000 : 30000;
      current = await attempt(path, timeout);
      changed(current.path);
      schedule();
      return { request: (req) => current.request(req), close: () => close(), upgrade };
    } catch (error) {
      if (error.revoked || error.limited || i + 1 === order.length) {
        close(error.revoked, error.limited);
        throw error;
      }
    }
  }
}

// Race only the authenticated handshakes. No request, cursor or application
// body enters a candidate until it has won. Keep each path's full deadline.
function negotiate(order, attempt, overlap) {
  return new Promise((resolve, reject) => {
    const pending = new Set();
    let next = 0,
      timer,
      limited,
      finished = false;
    function finish(link, error) {
      finished = true;
      clearTimeout(timer);
      for (const controller of pending) controller.abort();
      if (link) resolve(link);
      else reject(error);
    }
    function start() {
      const index = next++;
      const path = order[index];
      const fallback = next < order.length;
      const timeout = fallback ? 8500 : path === 'websocket' ? 10000 : 30000;
      const controller = new AbortController();
      pending.add(controller);
      // A slow but responsive host spends part of its head start enrolling
      // the account. Give it the same ICE window once enrollment completes.
      // If enrollment stalls or a later path has started, never hold it up.
      function headStart() {
        if (!overlap || !fallback || finished || limited || index !== next - 1) return;
        clearTimeout(timer);
        timer = setTimeout(start, 2500);
      }
      headStart();
      attempt(path, timeout, controller.signal, fallback, headStart).then(
        (link) => {
          pending.delete(controller);
          if (finished) return link.close();
          finish(link);
        },
        (error) => {
          pending.delete(controller);
          if (finished) return;
          if (error.revoked) return finish(null, error);
          if (error.limited) {
            limited = error;
            clearTimeout(timer);
          }
          // Only the newest failure can advance the timer. An older attempt
          // finishing late must not launch a duplicate fallback.
          if (!limited && fallback && index === next - 1) {
            clearTimeout(timer);
            start();
          } else if (!pending.size) finish(null, limited ?? error);
        }
      );
    }
    start();
  });
}

// A new path always means a fresh authenticated attachment. Never retry a
// request here. The application owns cursor recovery and mutation reconciliation.
export async function selectPath(paths, open, changed, ended, { overlap = false } = {}) {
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
  async function attempt(path, timeout, signal, fallback = false, onEnrolled) {
    let link;
    const disconnected = (revoked, limited) => {
      if (link && link === current) close(revoked, limited);
    };
    link = await open(path, disconnected, {
      path,
      timeout,
      signal,
      fallback,
      onEnrolled,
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
  try {
    current = await negotiate(order, attempt, overlap);
    changed(current.path);
    schedule();
    return { request: (req) => current.request(req), close: () => close(), upgrade };
  } catch (error) {
    close(error.revoked, error.limited);
    throw error;
  }
}

import WebSocket from 'ws';

export function validateLink(edge: string, token: string) {
  const loop = /^http:\/\/127\.0\.0\.1:\d+$/;
  if (!loop.test(edge) && (!edge.startsWith('https://') || new URL(edge).origin !== edge))
    throw Error('Use an HTTPS coordinator origin or loopback lab');
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw Error('Invalid link token');
}

// Outbound only. The remote end cannot select a destination on the owner's host.
export function uplink(local: string, edge: string, token: string, online: (ready: boolean) => void) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(local)) throw Error('Expected loopback host');
  validateLink(edge, token);
  let stopped = false,
    delay = 250,
    ws: WebSocket;
  let retry: NodeJS.Timeout | undefined;
  function open() {
    const peers = new Map<string, WebSocket>();
    const socket = new WebSocket(edge.replace(/^http/, 'ws') + '/host', {
      headers: { Authorization: 'Bearer ' + token },
      maxPayload: 98304,
      handshakeTimeout: 5000,
    });
    ws = socket;
    const watchdog = setTimeout(() => socket.terminate(), 25000);
    socket.on('ping', () => watchdog.refresh());
    socket.on('error', () => socket.terminate());
    socket.once('close', () => {
      clearTimeout(watchdog);
      online(false);
      for (const peer of peers.values()) peer.terminate();
      if (!stopped) {
        retry = setTimeout(open, delay);
        delay = Math.min(10000, delay * 2);
      }
    });
    socket.on('message', (data) => {
      try {
        const { id, frame, open, closed, ready } = JSON.parse(data.toString());
        if (ready) {
          delay = 250;
          online(true);
          return;
        }
        if (typeof id !== 'string' || id.length !== 36) throw Error();
        if (open) {
          if (peers.size >= 16 || peers.has(id)) throw Error();
          const peer = new WebSocket(local.replace('http:', 'ws:') + '/connect/signal', {
            origin: local,
            maxPayload: 65536,
            handshakeTimeout: 5000,
          });
          peers.set(id, peer);
          peer.once('error', () => peer.terminate());
          peer.once('close', (code) => {
            peers.delete(id);
            if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ id, closed: code }));
          });
          peer.on('message', (bytes) => {
            if (socket.bufferedAmount > 262144) return socket.terminate();
            if (socket.readyState === WebSocket.OPEN)
              socket.send(JSON.stringify({ id, frame: JSON.parse(bytes.toString()) }));
          });
          return;
        }
        const peer = peers.get(id);
        if (!peer) return;
        if (closed || peer.readyState !== WebSocket.OPEN || peer.bufferedAmount > 131072)
          return peer.terminate();
        peer.send(JSON.stringify(frame));
      } catch {
        socket.terminate();
      }
    });
  }
  open();
  return () => {
    stopped = true;
    clearTimeout(retry);
    ws.terminate();
  };
}

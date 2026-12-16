// Only signaling travels via this socket. Both peers gather ICE before sending SDP.
export function exchange(url: string, key: string, sdp: string): Promise<string> {
  const endpoint = new URL('/signal', url);
  if (endpoint.protocol === 'https:') endpoint.protocol = 'wss:';
  else if (endpoint.protocol === 'http:' && endpoint.hostname === '127.0.0.1') endpoint.protocol = 'ws:';
  else throw Error('Use HTTPS outside loopback');
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(endpoint);
    const timer = setTimeout(() => socket.close(), 90_000);
    socket.onopen = () => socket.send(JSON.stringify({ type: 'offer', key, sdp }));
    socket.onmessage = (e) => {
      try {
        const msg = JSON.parse(e.data);
        if (msg.type !== 'answer' || typeof msg.sdp !== 'string') throw Error('Invalid answer');
        resolve(msg.sdp);
      } catch (err) {
        socket.close();
        reject(err);
      }
    };
    socket.onerror = () => reject(Error('Signaling unavailable'));
    socket.onclose = () => {
      clearTimeout(timer);
      reject(Error('Pairing ended before answer'));
    };
  });
}

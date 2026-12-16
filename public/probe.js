import { byteChannel } from './channel.js';
const form = document.querySelector('form');
const status = document.querySelector('output');
form.onsubmit = (event) => {
  event.preventDefault();
  const key = form.querySelector('input').value;
  form.reset();
  form.hidden = true;
  const url = new URL('/signal', location.href);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(url);
  let peer,
    finished = false;
  const timeout = setTimeout(() => end('Connection timed out'), 45000);
  function end(message) {
    if (finished) return;
    finished = true;
    clearTimeout(timeout);
    status.value = message;
    socket.close();
    peer?.close();
  }
  status.value = 'Waiting for host';
  socket.onopen = () => socket.send(JSON.stringify({ type: 'join', key }));
  socket.onclose = (e) => {
    if (e.code !== 1000) end('Pairing unavailable');
  };
  socket.onmessage = async (e) => {
    try {
      const { sdp, stun } = JSON.parse(e.data);
      status.value = 'Connecting directly';
      peer = new RTCPeerConnection({ iceServers: stun ? [{ urls: stun }] : [] });
      peer.ondatachannel = ({ channel }) => {
        const nonce = new TextEncoder().encode(
          crypto.randomUUID() + (location.hash === '#large' ? '🧪'.repeat(2621440) + '!' : '')
        );
        const stream = byteChannel(channel, (bytes) => {
          if (bytes.length !== nonce.length || !bytes.every((b, i) => nonce[i] === b))
            return end('Unexpected response');
          verify().catch(() => end('Could not verify path'));
        });
        async function verify() {
          const stats = await peer.getStats();
          const transport = [...stats.values()].find((s) => s.selectedCandidatePairId);
          const pair = stats.get(transport?.selectedCandidatePairId);
          const local = stats.get(pair?.localCandidateId),
            remote = stats.get(pair?.remoteCandidateId);
          const direct = [local, remote].every((c) => ['host', 'srflx', 'prflx'].includes(c?.candidateType));
          if (!direct || pair.state !== 'succeeded' || transport.dtlsState !== 'connected')
            return end('Echo received; direct path unverified');
          end(
            `Direct echo verified: ${local.protocol} ${local.candidateType}/${remote.candidateType}, DTLS connected, ${nonce.length} bytes`
          );
        }
        const send = () => stream.send(nonce).catch(() => end('Send failed'));
        if (channel.readyState === 'open') send();
        else channel.onopen = send;
      };
      const gathered = new Promise(
        (resolve) =>
          (peer.onicecandidate = (e) => {
            if (!e.candidate) resolve();
          })
      );
      await peer.setRemoteDescription({ type: 'offer', sdp });
      await peer.setLocalDescription(await peer.createAnswer());
      await gathered;
      socket.send(JSON.stringify({ type: 'answer', sdp: peer.localDescription.sdp }));
    } catch {
      end('Negotiation failed');
    }
  };
};

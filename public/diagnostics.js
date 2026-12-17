import { dial } from './connect/session.js';

// Retain only the transport and candidate type from the signed descriptions.
function candidates(sdp) {
  const types = new Set();
  for (const line of sdp.split(/\r?\n/)) {
    const match = /^a=candidate:\S+ \d+ (udp|tcp) \d+ \S+ \d+ typ (host|srflx|prflx|relay)\b/i.exec(line);
    if (match) types.add((match[2] + '/' + match[1]).toLowerCase());
  }
  return [...types].join(', ') || 'none';
}

export async function diagnose(machine) {
  const dialog = document.querySelector('#diagnostics');
  const status = dialog.querySelector('p');
  const report = dialog.querySelector('pre');
  const copy = dialog.querySelector('#copy-report');
  const start = performance.now();
  const lines = new Map();
  let finished = false,
    timer,
    socket,
    peer;
  const set = (key, value) => {
    if (finished) return;
    lines.set(key, value);
    report.textContent = [...lines].map(([label, text]) => label + '  ' + text).join('\n');
  };
  const step = (label) => set(label, ((performance.now() - start) / 1000).toFixed(1) + 's');
  const end = (reason, success = false) => {
    if (finished) return;
    clearInterval(timer);
    if (peer) {
      set('ICE', peer.iceConnectionState);
      set('Peer', peer.connectionState);
    }
    step(reason);
    copy.disabled = false;
    finished = true;
    status.textContent = success
      ? 'Connected. The test channel has closed.'
      : 'Connection failed. Copy the report to share the results.';
  };
  const cancel = new AbortController();
  dialog.onclose = () => {
    finished = true;
    clearInterval(timer);
    cancel.abort();
    socket?.close();
    peer?.close();
    report.textContent = '';
    dialog.onclose = copy.onclick = null;
  };
  dialog.querySelector('#close-test').onclick = () => dialog.close();
  copy.disabled = true;
  copy.textContent = 'Copy report';
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(report.textContent);
      if (!cancel.signal.aborted) copy.textContent = 'Copied';
    } catch {
      if (!cancel.signal.aborted) status.textContent = 'Select the report to copy it manually.';
    }
  };
  status.textContent = 'Testing a private connection. Allow up to 35 seconds.';
  step('Test started');
  dialog.showModal();

  async function sample() {
    try {
      const stats = await peer.getStats();
      let sent = 0,
        received = 0,
        replies = 0;
      for (const row of stats.values()) {
        if (row.type === 'transport' && row.dtlsState) set('DTLS', row.dtlsState);
        if (row.type !== 'candidate-pair') continue;
        sent += row.requestsSent ?? 0;
        received += row.requestsReceived ?? 0;
        replies += row.responsesReceived ?? 0;
      }
      set(
        'ICE checks',
        sent + ' sent, ' + received + ' inbound, ' + replies + (replies === 1 ? ' reply' : ' replies')
      );
    } catch {
      set('ICE checks', 'unavailable');
    }
  }
  const diagnostics = {
    step,
    end,
    observe(pc, ws) {
      peer = pc;
      ws.onopen = () => step('Signaling open');
      pc.onicecandidateerror = (e) => set('ICE gathering error', e.errorCode);
      pc.oniceconnectionstatechange = () => set('ICE', pc.iceConnectionState);
      timer = setInterval(sample, 1000);
    },
    offer(sdp) {
      step('Offer verified');
      set('Computer', candidates(sdp));
    },
    answered(answer) {
      set('Browser', candidates(answer));
      step('Answer sent');
    },
  };
  let stage = 'Could not load connection settings';
  try {
    const response = await fetch('/connect/ice', {
      signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(5000)]),
    });
    if (!response.ok) return end('Settings HTTP ' + response.status);
    const { stun } = await response.json();
    set('STUN', stun ? 'configured' : 'off');
    stage = 'Could not start WebRTC';
    const signal = () => {
      cancel.signal.throwIfAborted();
      const url = new URL('/connect/signal', location.href);
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      url.searchParams.set('machine', machine);
      socket = new WebSocket(url);
      return socket;
    };
    const channel = await dial(null, signal, RTCPeerConnection, () => {}, stun, diagnostics);
    try {
      step('Data channel open');
      await Promise.race([sample(), new Promise((resolve) => setTimeout(resolve, 500))]);
      end('Test complete', true);
    } finally {
      channel.close();
    }
  } catch {
    end(stage);
  }
}

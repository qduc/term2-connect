import { link } from './link.js';

const encoder = new TextEncoder();
const algorithm = { name: 'ECDSA', namedCurve: 'P-256' };
const digest = { name: 'ECDSA', hash: 'SHA-256' };
const base64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const decode = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const transcript = (...fields) => encoder.encode(JSON.stringify(['term2-local-v1', ...fields]));
const sign = async (key, ...fields) => base64(await crypto.subtle.sign(digest, key, transcript(...fields)));
export async function enroll(signal, code, exportable = false) {
  const keys = await crypto.subtle.generateKey(algorithm, exportable, ['sign', 'verify']);
  const key = base64(await crypto.subtle.exportKey('spki', keys.publicKey));
  const proof = await sign(keys.privateKey, 'enroll', code, key);
  const enrolled = await new Promise((resolve, reject) => {
    const ws = signal();
    const timeout = setTimeout(() => ws.close(), 15000);
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.type === 'challenge') ws.send(JSON.stringify({ type: 'enroll', key, code, proof }));
      else if (m.type === 'enrolled') resolve(m);
    };
    ws.onclose = () => {
      clearTimeout(timeout);
      reject(Error('Pairing failed'));
    };
  });
  return { ...enrolled, key: keys.privateKey };
}
export async function dial(d, signal, Peer, ended, stun, diagnostics) {
  const account = !d;
  const keys = account ? await crypto.subtle.generateKey(algorithm, false, ['sign', 'verify']) : null;
  const importHost = (value) => crypto.subtle.importKey('spki', decode(value), algorithm, false, ['verify']);
  let host = account ? null : await importHost(d.host);
  const peer = new Peer({ iceServers: stun ? [{ urls: stun }] : [] });
  let ws;
  try {
    ws = signal();
  } catch (error) {
    peer.close();
    throw error;
  }
  return new Promise((resolve, reject) => {
    diagnostics?.observe(peer, ws);
    const timeout = setTimeout(() => stop(false, '30s connection timeout'), 30000);
    let nonce,
      closed = false,
      transport;
    function stop(revoked = false, reason = 'Signaling or negotiation failed') {
      if (closed) return;
      closed = true;
      diagnostics?.end(reason);
      clearTimeout(timeout);
      transport?.end();
      ws.close();
      peer.close();
      reject(Error('Connection closed'));
      ended(revoked);
    }
    ws.onclose = (e) => stop(e.code === 4003 || e.code === 4004, 'Signaling closed (' + e.code + ')');
    peer.onconnectionstatechange = () => {
      if (peer.connectionState === 'failed') stop(false, 'Peer connection failed');
    };
    peer.ondatachannel = ({ channel }) => {
      channel.onclose = () => stop(false, 'Data channel closed');
      transport = client(channel);
      const ready = () => {
        clearTimeout(timeout);
        resolve({ request: transport.request, close: () => stop() });
      };
      if (channel.readyState === 'open') ready();
      else channel.onopen = ready;
    };
    ws.onmessage = async (e) => {
      try {
        const m = JSON.parse(e.data);
        if (m.type === 'challenge' && !nonce) {
          diagnostics?.step('Challenge received');
          nonce = m.nonce;
          if (account) {
            if (!m.accountCode) return stop();
            const code = m.accountCode;
            const key = base64(await crypto.subtle.exportKey('spki', keys.publicKey));
            const proof = await sign(keys.privateKey, 'enroll', code, key);
            ws.send(JSON.stringify({ type: 'enroll', key, code, proof }));
            return;
          }
        } else if (account && !d && nonce && m.type === 'enrolled') {
          d = { name: m.name, id: m.id, key: keys.privateKey };
          host = await importHost(m.host);
        } else if (m.type !== 'offer') return stop();
        const { id } = d;
        if (m.type !== 'offer') {
          ws.send(
            JSON.stringify({
              type: 'join',
              name: d.name,
              id,
              proof: await sign(d.key, 'join', d.name, id, nonce),
            })
          );
          diagnostics?.step('Join sent');
          return;
        }
        if (
          m.type !== 'offer' ||
          !(await crypto.subtle.verify(
            digest,
            host,
            decode(m.signature),
            transcript('offer', d.name, id, nonce, m.sdp)
          ))
        )
          return stop();
        diagnostics?.offer(m.sdp);
        const gathered = new Promise(
          (resolve) =>
            (peer.onicecandidate = (e) => {
              if (!e.candidate) resolve();
            })
        );
        await peer.setRemoteDescription({ type: 'offer', sdp: m.sdp });
        diagnostics?.step('Offer accepted');
        await peer.setLocalDescription(await peer.createAnswer());
        // Send the candidates we have even if another interface has stalled.
        const grace = AbortSignal.timeout(3000);
        await Promise.race([gathered, new Promise((resolve) => grace.addEventListener('abort', resolve))]);
        if (closed) return;
        const sdp = peer.localDescription.sdp;
        ws.send(
          JSON.stringify({
            type: 'answer',
            sdp,
            proof: await sign(d.key, 'answer', d.name, id, nonce, m.sdp, sdp),
          })
        );
        diagnostics?.answered(sdp);
      } catch {
        stop();
      }
    };
  });
}

function client(channel) {
  let next = 0,
    closed = false;
  const pending = new Map();
  const stream = link(channel, (frame) => pending.get(frame.id)?.accept(frame));
  function send(frame) {
    stream.send(frame).catch(() => stream.close());
  }
  return {
    end() {
      closed = true;
      for (const p of pending.values()) p.fail(Error('Disconnected'));
      stream.close();
    },
    async request(req) {
      const body = req.method === 'POST' ? await req.text() : undefined;
      req.signal.throwIfAborted();
      if (closed || pending.size >= 30) throw Error('Remote connection unavailable');
      const id = ++next,
        url = new URL(req.url);
      return new Promise((resolve, reject) => {
        let controller,
          credit = false;
        const deadline = setTimeout(() => {
          send({ type: 'cancel', id });
          fail(Error('Host timed out'));
        }, 40000);
        function release() {
          clearTimeout(deadline);
          pending.delete(id);
          req.signal.removeEventListener('abort', cancel);
        }
        function fail(e) {
          release();
          if (controller) controller.error(e);
          else reject(e);
        }
        function cancel() {
          send({ type: 'cancel', id });
          fail(req.signal.reason ?? Error('Cancelled'));
        }
        function pull() {
          if (credit) {
            credit = false;
            send({ type: 'pull', id });
          }
        }
        function accept(frame) {
          if (frame.type === 'error') {
            if (controller) return fail(Error('Upstream interrupted'));
            release();
            resolve(
              Response.json(
                { error: { message: frame.status === 403 ? 'Local-only operation' : 'Host unavailable' } },
                { status: frame.status }
              )
            );
          } else if (frame.type === 'head') {
            if (frame.headers['content-type']?.includes('text/event-stream')) clearTimeout(deadline);
            const content = [204, 205, 304].includes(frame.status)
              ? null
              : new ReadableStream({
                  start(c) {
                    controller = c;
                  },
                  pull,
                  cancel,
                });
            resolve(new Response(content, { status: frame.status, headers: frame.headers }));
          } else if (frame.type === 'chunk') {
            controller.enqueue(encoder.encode(frame.text));
            credit = true;
            if (controller.desiredSize > 0) pull();
          } else if (frame.type === 'end') {
            release();
            controller?.close();
          }
        }
        pending.set(id, { fail, accept });
        req.signal.addEventListener('abort', cancel, { once: true });
        send({ type: 'request', id, method: req.method, path: url.pathname + url.search, body });
      });
    },
  };
}

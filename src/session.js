import { describe } from './ice.js';
import { fields } from './binding.js';
import { link } from './link.js';
import { INITIAL } from './resume.js';
import { expand, history, supported } from './compact.js';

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
export async function dial(d, signal, Peer, ended, stun, diagnostics, options = {}) {
  const account = !d;
  const path = options.path ?? 'direct';
  if (path !== 'direct' && (!account || !['turn', 'websocket'].includes(path)))
    throw Error('Unsupported path');
  const keys = account ? await crypto.subtle.generateKey(algorithm, false, ['sign', 'verify']) : null;
  const importHost = (value) => crypto.subtle.importKey('spki', decode(value), algorithm, false, ['verify']);
  let host = account ? null : await importHost(d.host);
  const relay = path === 'websocket' ? await import('./relay.js') : null;
  const local = await relay?.recipient();
  options.signal?.throwIfAborted();
  let peer = path === 'direct' ? new Peer({ iceServers: stun ? [{ urls: stun }] : [] }) : null;
  let ws;
  try {
    ws = signal(path);
    ws.binaryType = 'arraybuffer';
  } catch (error) {
    peer?.close();
    throw error;
  }
  return new Promise((resolve, reject) => {
    let timeout = setTimeout(() => stop(false, 'Connection timeout'), options.timeout ?? 30000);
    let disconnected;
    let nonce,
      offered = false,
      closed = false,
      channel,
      transport;
    function cancel() {
      stop();
    }
    options.signal?.addEventListener('abort', cancel, { once: true });
    function stop(revoked = false, reason = 'Signaling or negotiation failed', limited = false) {
      if (closed) return;
      closed = true;
      diagnostics?.end(reason);
      clearTimeout(timeout);
      clearTimeout(disconnected);
      options.signal?.removeEventListener('abort', cancel);
      transport?.end();
      channel?.close();
      ws.close();
      peer?.close();
      reject(Object.assign(Error('Connection closed'), { revoked, limited }));
      ended(revoked, limited);
    }
    function ready() {
      if (closed) return;
      clearTimeout(timeout);
      resolve({ request: transport.request, drain: transport.drain, close: cancel, path });
    }
    ws.onclose = (e) =>
      stop(e.code === 4003 || e.code === 4004, 'Signaling closed (' + e.code + ')', e.code === 4008);
    function observe() {
      diagnostics?.observe(peer, ws);
      peer.onconnectionstatechange = () => {
        if (peer.connectionState === 'failed') stop(false, 'Peer connection failed');
        clearTimeout(disconnected);
        if (peer.connectionState === 'disconnected')
          disconnected = setTimeout(() => stop(false, 'Peer disconnected'), 5000);
      };
      peer.ondatachannel = (event) => {
        if (closed || channel) return stop();
        channel = event.channel;
        channel.onclose = cancel;
        transport = client(channel, options.cache);
        if (channel.readyState === 'open') ready();
        else channel.onopen = ready;
      };
    }
    if (peer) observe();
    ws.onmessage = async (e) => {
      if (closed) return;
      try {
        if (e.data instanceof ArrayBuffer) {
          if (!relay || !channel) return stop();
          return channel.receive(e.data);
        }
        const m = JSON.parse(e.data);
        if (m.type === 'challenge' && !nonce) {
          if ((m.path ?? 'direct') !== path) return stop();
          diagnostics?.step('Challenge received');
          nonce = m.nonce;
          if (path === 'turn') {
            if (!m.turn) return stop();
            peer = new Peer({ iceServers: [m.turn], iceTransportPolicy: 'relay' });
            observe();
          }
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
          options.onEnrolled?.();
        } else if (m.type !== 'offer' || !nonce || !d || offered) return stop();
        const { name, id } = d;
        const bound = (action, ...rest) => fields(path, action, name, id, nonce, ...rest);
        if (m.type !== 'offer') {
          const join = local ? [local.key] : [];
          const proof = await sign(d.key, ...bound('join', ...join));
          ws.send(JSON.stringify({ type: 'join', name, id, proof, recipient: local?.key }));
          diagnostics?.step('Join sent');
          return;
        }
        offered = true;
        const offer = relay ? [local.key, m.key, m.enc] : [m.sdp];
        if (
          !(await crypto.subtle.verify(
            digest,
            host,
            decode(m.signature),
            transcript(...bound('offer', ...offer))
          ))
        )
          return stop(true, 'Invalid host proof');
        if (relay) {
          const binding = [name, id, nonce, local.key, m.key];
          const incoming = await local.open(m.enc, 'host', binding);
          const outgoing = await relay.sender(m.key, 'browser', binding);
          const proof = await sign(d.key, ...bound('answer', ...offer, outgoing.enc));
          if (closed) return;
          channel = relay.encryptedChannel(
            outgoing,
            incoming,
            (record) => {
              if (ws.bufferedAmount > 512 * 1024 || ws.readyState !== 1) return stop();
              ws.send(record);
            },
            cancel,
            ready
          );
          transport = client(channel, options.cache);
          ws.send(JSON.stringify({ type: 'answer', enc: outgoing.enc, proof }));
          return;
        }
        diagnostics?.offer(m.sdp);
        await peer.setRemoteDescription({ type: 'offer', sdp: m.sdp });
        diagnostics?.step('Offer accepted');
        const sdp = await describe(peer, await peer.createAnswer(), path);
        if (closed) return;
        const proof = await sign(d.key, ...bound('answer', ...offer, sdp));
        ws.send(JSON.stringify({ type: 'answer', sdp, proof }));
        diagnostics?.answered(sdp);
        if (options.fallback && !transport && !closed) {
          // Once both descriptions have been exchanged, waiting for ICE to
          // give up on a blocked path costs tens of seconds. The selector can
          // try another transport and check for a direct path again later.
          clearTimeout(timeout);
          timeout = setTimeout(() => stop(false, 'ICE checks timed out'), 2500);
        }
        if (path === 'turn' && (!/ typ relay\b/.test(sdp) || !/ typ relay\b/.test(m.sdp)))
          stop(false, 'No TURN candidates');
      } catch {
        stop();
      }
    };
  });
}

function client(channel, cache) {
  const compact = supported();
  let drained;
  const checkDrain = () => {
    if (drained && ![...pending.values()].some((p) => !p.streaming)) drained();
  };
  let next = 0,
    closed = false;
  const pending = new Map();
  const stream = link(channel, (frame) => pending.get(frame.id)?.accept(frame));
  function send(frame, admit) {
    // An open WebRTC channel can still lose its first request before the host
    // receives it. Bound the first small frame's ACK, not the HTTP response.
    const startup = frame.id === 1 && frame.type === 'request' && frame.method === 'GET' && !channel.credit;
    const timer = startup ? setTimeout(() => stream.close(), 4000) : undefined;
    stream
      .send(frame, admit)
      .catch(() => stream.close())
      .finally(() => clearTimeout(timer));
  }
  return {
    drain() {
      return new Promise((resolve) => {
        drained = resolve;
        checkDrain();
      });
    },
    end() {
      closed = true;
      for (const p of pending.values()) p.fail(Error('Disconnected'));
      stream.close();
    },
    async request(req) {
      const body = req.method === 'POST' ? await req.text() : undefined;
      const url = new URL(req.url);
      const replay = compact && req.method === 'GET' ? await cache?.watch(url) : undefined;
      req.signal.throwIfAborted();
      if (closed || pending.size >= 30) throw Error('Remote connection unavailable');
      const id = ++next;
      return new Promise((resolve, reject) => {
        let controller,
          started = false,
          decoding = false,
          dictionary = new Uint8Array(),
          credit = false;
        const deadline = setTimeout(() => {
          if (started) send({ type: 'cancel', id });
          fail(Error('Host timed out'));
        }, 40000);
        function release() {
          clearTimeout(deadline);
          pending.delete(id);
          req.signal.removeEventListener('abort', cancel);
          checkDrain();
        }
        function fail(e) {
          release();
          if (controller) controller.error(e);
          else reject(e);
        }
        function cancel() {
          if (started) send({ type: 'cancel', id });
          fail(req.signal.reason ?? Error('Cancelled'));
        }
        function pull() {
          if (credit) {
            credit = false;
            if (channel.credit) channel.credit(id);
            else send({ type: 'pull', id });
          }
        }
        function deliver(bytes) {
          replay?.observe(bytes);
          controller.enqueue(bytes);
          credit = true;
          if (controller.desiredSize > 0) pull();
        }
        function accept(frame) {
          if (decoding) return stream.close();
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
            if (frame.headers['content-type']?.includes('text/event-stream')) {
              clearTimeout(deadline);
              pending.get(id).streaming = true;
              checkDrain();
            }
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
          } else if (frame.type === 'reuse') {
            if (
              !replay?.prior ||
              !controller ||
              credit ||
              (dictionary.length &&
                (dictionary.length !== INITIAL.length || !dictionary.every((v, i) => v === replay.prior[i])))
            )
              return stream.close();
            const rest = replay.prior.slice(dictionary.length);
            dictionary = history(dictionary, rest);
            deliver(rest);
          } else if (frame.type === 'compressed') {
            if (!compact || !controller || credit) return stream.close();
            // One credit per chunk. Do not grant the next until decoding and
            // consumption complete. Cancellation may win while inflating.
            decoding = true;
            void expand(dictionary, frame.bytes, frame.size, frame.delta)
              .then((bytes) => {
                if (!pending.has(id)) return;
                dictionary = history(dictionary, bytes);
                decoding = false;
                deliver(bytes);
              })
              .catch(() => stream.close());
          } else if (frame.type === 'chunk') {
            deliver(encoder.encode(frame.text));
          } else if (frame.type === 'end') {
            release();
            controller?.close();
          }
        }
        pending.set(id, { fail, accept });
        req.signal.addEventListener('abort', cancel, { once: true });
        send(
          {
            type: 'request',
            id,
            method: req.method,
            path: url.pathname + url.search,
            body,
            resume: replay?.hint,
            accept: compact ? 'deflate-v2' : undefined,
          },
          () => {
            if (!pending.has(id) || closed) return false;
            started = true;
            return true;
          }
        );
      });
    },
  };
}

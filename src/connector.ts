import { describe } from './ice.js';
import { LABEL, type OrderedChannel } from './channel.js';
import { fields } from './binding.js';
import { bridge } from './bridge.ts';
import { Registry, signed, valid } from './access.ts';

type Join = {
  directory: string;
  name: string;
  id: string;
  nonce: string;
  proof: string;
  path?: 'direct' | 'turn' | 'websocket';
  recipient?: string;
  turn?: RTCIceServer;
};

// Only this child loads native WebRTC. Signaling owns the lifetime of the
// attachment, including the HPKE keys and any active loopback requests.
const deadline = setTimeout(stop, 30000);
let stopped = false;
let disconnect: (() => void) | undefined;
function stop() {
  if (stopped) return;
  stopped = true;
  clearTimeout(deadline);
  disconnect?.();
  if (process.connected) process.disconnect?.();
}
process.on('disconnect', stop);

process.once(
  'message',
  async ({ directory, name, id, nonce, proof, path = 'direct', recipient, turn }: Join) => {
    try {
      const registry = new Registry(directory);
      const device = registry.device(name, id);
      const binding = [name, id, nonce];
      const join = path === 'websocket' ? [recipient] : [];
      if (!valid(device.key, proof, ...fields(path, 'join', name, id, nonce, ...join))) return stop();
      const host = registry.get(name);
      function activate(channel: OrderedChannel) {
        if (stopped) return channel.close();
        clearTimeout(deadline);
        bridge(channel, host.origin, path !== 'direct');
        process.send?.({ type: 'active' });
      }
      function verified(signature: string, ...parts: string[]) {
        const grant = new Registry(directory).device(name, id);
        return valid(grant.key, signature, ...fields(path, 'answer', name, id, nonce, ...parts));
      }
      if (path === 'websocket') {
        if (!recipient) return stop();
        const relay = await import('./relay.js');
        const local = await relay.recipient();
        const session = [...binding, recipient, local.key];
        const outgoing = await relay.sender(recipient, 'host', session);
        const offer = [recipient, local.key, outgoing.enc];
        const signature = signed(host.secret, ...fields(path, 'offer', name, id, nonce, ...offer));
        process.once('message', async ({ enc, proof }: Record<string, string>) => {
          try {
            if (!verified(proof, ...offer, enc)) return stop();
            const incoming = await local.open(enc, 'browser', session);
            const channel = relay.encryptedChannel(
              outgoing,
              incoming,
              (record: ArrayBuffer) => {
                if (!process.send?.(Buffer.from(record))) stop();
              },
              stop,
              undefined
            );
            disconnect = channel.close;
            process.on('message', (data) => {
              if (Buffer.isBuffer(data)) channel.receive(data);
              else stop();
            });
            activate(channel);
            channel.send(new ArrayBuffer(0));
          } catch {
            stop();
          }
        });
        process.send?.({ type: 'offer', key: local.key, enc: outgoing.enc, signature });
        return;
      }
      const stun = process.env.STUN_URL;
      if (stun && !/^stun:[a-zA-Z0-9.-]+:\d{1,5}$/.test(stun)) return stop();
      if (path === 'turn' && !turn) return stop();
      const { default: rtc } = await import('@roamhq/wrtc');
      if (stopped) return;
      const pc = new rtc.RTCPeerConnection(
        path === 'turn'
          ? { iceServers: [turn!], iceTransportPolicy: 'relay' }
          : { iceServers: stun ? [{ urls: stun }] : [] }
      );
      disconnect = () => pc.close();
      const channel = pc.createDataChannel(LABEL, { ordered: true });
      channel.onclose = stop;
      pc.onconnectionstatechange = () => {
        if (['failed', 'closed'].includes(pc.connectionState)) stop();
      };
      const offer = await describe(pc, await pc.createOffer(), path);
      if (path === 'turn' && !/ typ relay\b/.test(offer)) return stop();
      const signature = signed(host.secret, ...fields(path, 'offer', name, id, nonce, offer));
      process.once('message', async ({ sdp, proof }: Record<string, string>) => {
        try {
          if (!verified(proof, offer, sdp)) return stop();
          channel.onopen = () => activate(channel);
          await pc.setRemoteDescription({ type: 'answer', sdp });
        } catch {
          stop();
        }
      });
      process.send?.({ type: 'offer', sdp: offer, signature });
    } catch {
      stop();
    }
  }
);

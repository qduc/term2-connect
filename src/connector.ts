import rtc from '@roamhq/wrtc';
import { LABEL } from './channel.js';
import { bridge } from './bridge.ts';
import { Registry, signed, valid } from './access.ts';

// Only this child loads the native binding. The coordinator owns its IPC lifetime;
// closing either signaling endpoint tears down this attachment, never the daemon.
const stun = process.env.STUN_URL;
if (stun && !/^stun:[a-zA-Z0-9.-]+:\d{1,5}$/.test(stun)) throw Error('Invalid STUN endpoint');
const pc = new rtc.RTCPeerConnection({ iceServers: stun ? [{ urls: stun }] : [] });
const channel = pc.createDataChannel(LABEL, { ordered: true });
const deadline = setTimeout(stop, 30000);
let phase = 'start';
function stop() {
  if (phase === 'closed') return;
  phase = 'closed';
  clearTimeout(deadline);
  pc.close();
  if (process.connected) process.disconnect?.();
}
process.on('disconnect', stop);
channel.onclose = stop;
pc.onconnectionstatechange = () => {
  if (['failed', 'closed'].includes(pc.connectionState)) stop();
};
process.once('message', async ({ directory, name, id, nonce, proof }: Record<string, string>) => {
  try {
    const registry = new Registry(directory);
    const device = registry.device(name, id);
    if (!valid(device.key, proof, 'join', name, id, nonce)) return stop();
    const host = registry.get(name);
    const gathered = new Promise<void>(
      (resolve) =>
        (pc.onicecandidate = (e) => {
          if (!e.candidate) resolve();
        })
    );
    await pc.setLocalDescription(await pc.createOffer());
    // Unreachable interfaces can keep gathering long after other interfaces
    // returned usable candidates. Leave time for the answer and ICE checks.
    const grace = AbortSignal.timeout(3000);
    await Promise.race([gathered, new Promise((resolve) => grace.addEventListener('abort', resolve))]);
    const offer = pc.localDescription!.sdp;
    const signature = signed(host.secret, 'offer', name, id, nonce, offer);
    phase = 'offered';
    process.once('message', async ({ sdp, proof }: Record<string, string>) => {
      try {
        const grant = new Registry(directory).device(name, id);
        if (phase !== 'offered' || !valid(grant.key, proof, 'answer', name, id, nonce, offer, sdp))
          return stop();
        channel.onopen = () => {
          clearTimeout(deadline);
          phase = 'active';
          bridge(channel, host.origin);
          process.send?.({ type: 'active' });
        };
        await pc.setRemoteDescription({ type: 'answer', sdp });
      } catch {
        stop();
      }
    });
    process.send?.({ type: 'offer', sdp: offer, signature });
  } catch {
    stop();
  }
});

import rtc from '@roamhq/wrtc';
import { readFileSync } from 'node:fs';
import { exchange } from './offer.ts';

const { url, hostKey } = process.env.CONNECT_URL
  ? { url: process.env.CONNECT_URL, hostKey: process.env.HOST_KEY }
  : JSON.parse(readFileSync('.pairing.json', 'utf8'));
if (!hostKey) throw Error('Missing host key');
const stun = process.env.STUN_URL;
const pc = new rtc.RTCPeerConnection({ iceServers: stun ? [{ urls: stun }] : [] });
const deadline = setTimeout(() => {
  console.error('Probe timed out');
  pc.close();
  process.exit(1);
}, 100_000);
try {
  const channel = pc.createDataChannel('echo');
  let echoed = false;
  const closed = new Promise<void>((resolve) => (channel.onclose = () => resolve()));
  channel.onmessage = (e) => {
    if (echoed || typeof e.data !== 'string' || !/^[0-9a-f-]{36}$/.test(e.data)) return channel.close();
    channel.send(e.data);
    echoed = true;
  };
  const gathered = new Promise<void>(
    (resolve) =>
      (pc.onicecandidate = (e) => {
        if (!e.candidate) resolve();
      })
  );
  await pc.setLocalDescription(await pc.createOffer());
  await gathered;
  const sdp = await exchange(url, hostKey, pc.localDescription!.sdp);
  await pc.setRemoteDescription({ type: 'answer', sdp });
  await closed;
  if (!echoed) throw Error('Channel closed without echo');
  console.log('Echo sent; peer disconnected');
} finally {
  clearTimeout(deadline);
  pc.close();
}

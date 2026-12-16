import rtc from '@roamhq/wrtc';
import { readFileSync } from 'node:fs';
import { exchange } from './offer.ts';
import { byteChannel, LABEL } from './channel.js';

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
  const channel = pc.createDataChannel(LABEL);
  let delivery: Promise<boolean> | undefined;
  const closed = new Promise<void>((resolve) => (channel.onclose = () => resolve()));
  const transport = byteChannel(channel, (bytes) => {
    if (delivery) return transport.close();
    delivery = transport.send(bytes).then(
      () => true,
      () => false
    );
  });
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
  if (!(await delivery)) throw Error('Channel closed without confirmed echo');
  console.log('Echo sent; peer disconnected');
} finally {
  clearTimeout(deadline);
  pc.close();
}

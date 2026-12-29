import { Aes128Gcm, CipherSuite, DhkemP256HkdfSha256, HkdfSha256 } from '@hpke/core';
import { LABEL } from './channel.js';

// RFC 9180 Base mode, one fresh recipient key and one sender context per
// direction. Authentication comes from the signed join, offer and answer.
// Neither endpoint sends an application byte before verifying the other.
const suite = new CipherSuite({
  kem: new DhkemP256HkdfSha256(),
  kdf: new HkdfSha256(),
  aead: new Aes128Gcm(),
});
const encode = (data) => btoa(String.fromCharCode(...new Uint8Array(data)));
function decode(value) {
  if (typeof value !== 'string' || value.length !== 88) throw Error('Invalid relay key');
  const bytes = Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
  if (bytes.length !== 65 || encode(bytes) !== value) throw Error('Invalid relay key');
  return bytes;
}
function info(direction, binding) {
  return new TextEncoder().encode(JSON.stringify(['term2-relay-v1', direction, ...binding]));
}

export async function recipient() {
  const pair = await suite.kem.generateKeyPair();
  return {
    key: encode(await suite.kem.serializePublicKey(pair.publicKey)),
    open: (enc, direction, binding) =>
      suite.createRecipientContext({
        recipientKey: pair.privateKey,
        enc: decode(enc),
        info: info(direction, binding),
      }),
  };
}
export async function sender(key, direction, binding) {
  const context = await suite.createSenderContext({
    recipientPublicKey: await suite.kem.deserializePublicKey(decode(key)),
    info: info(direction, binding),
  });
  return { enc: encode(context.enc), context };
}

// Match byteChannel's ordered binary interface. Bound both directions, serialize
// HPKE sequence numbers and discard async completions after revocation.
export function encryptedChannel(outgoing, incoming, transmit, ended, confirmed) {
  let closed = false;
  const events = new EventTarget();
  function close() {
    if (closed) return;
    closed = true;
    events.dispatchEvent(new Event('close'));
    ended();
  }
  function queue(transform, deliver, min, max) {
    let tail = Promise.resolve(),
      count = 0;
    return (bytes) => {
      if (closed) return;
      if (++count > 32 || bytes.byteLength < min || bytes.byteLength > max) return close();
      tail = tail
        .then(async () => {
          if (closed) return;
          const result = await transform(bytes);
          count--;
          if (!closed) deliver(result);
        })
        .catch(close);
    };
  }
  const channel = {
    label: LABEL,
    ordered: true,
    binaryType: 'arraybuffer',
    get readyState() {
      return closed ? 'closed' : 'open';
    },
    addEventListener: events.addEventListener.bind(events),
    onmessage: null,
    // Browser-to-host pull grants one response chunk. It is already bounded
    // by the number of streams and delivered in order. A four-byte request ID
    // avoids a whole message/ACK round trip per chunk, even on idle SSE.
    ...(confirmed
      ? {
          credit(id) {
            const word = new DataView(new ArrayBuffer(4));
            word.setUint32(0, id);
            channel.send(word.buffer);
          },
        }
      : { oncredit: null }),
    close,
    send: queue((bytes) => outgoing.context.seal(bytes), transmit, 0, 16396),
    receive: queue(
      (bytes) => incoming.open(bytes),
      (data) => {
        if (confirmed) {
          // Empty authenticated first record proves the host accepted the answer.
          if (data.byteLength !== 0) return close();
          confirmed();
          confirmed = undefined;
        } else if (data.byteLength === 4 && channel.oncredit)
          channel.oncredit(new DataView(data).getUint32(0));
        else if (data.byteLength >= 8 && channel.onmessage) channel.onmessage({ data });
        else close();
      },
      16,
      16412
    ),
  };
  return channel;
}

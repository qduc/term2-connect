// @ts-check
// Reliable, ordered binary frames. Integers are unsigned big-endian.
// DATA: message ID, offset, total bytes, payload. ACK: message ID, next offset.
const CHUNK = 16 * 1024;
const WINDOW = 8;
const MAX = 16 * 1024 * 1024;
export const LABEL = 'term2-bytes-v1';

/**
 * One message per direction in flight. The caller owns the input until send settles.
 * @typedef {{label:string, ordered:boolean, binaryType:string, readyState:string,
 *   send:(frame:ArrayBuffer)=>void, close:()=>void, addEventListener:(type:string, fn:()=>void)=>void,
 *   credit?: (id:number)=>void, oncredit?: ((id:number)=>void)|null,
 *   onmessage: ((event:MessageEvent)=>void)|null}} OrderedChannel
 * @param {OrderedChannel} channel
 * @param {(bytes: Uint8Array) => void} receive
 */
export function byteChannel(channel, receive) {
  if (channel.label !== LABEL || !channel.ordered) throw Error('Unsupported channel');
  channel.binaryType = 'arraybuffer';
  let stopped = false;
  let txId = 1,
    rxId = 1;
  /** @type {{bytes: Uint8Array, sent:number, ack:number, resolve:()=>void, reject:(e:Error)=>void}|undefined} */
  let tx;
  /** @type {{bytes:Uint8Array, offset:number}|undefined} */
  let rx;
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let sendTimer;
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let receiveTimer;

  function close(reason = 'Channel closed') {
    if (stopped) return;
    stopped = true;
    clearTimeout(sendTimer);
    clearTimeout(receiveTimer);
    tx?.reject(Error(reason));
    tx = rx = undefined;
    channel.close();
  }
  channel.addEventListener('close', () => close());
  channel.addEventListener('error', () => close('Channel error'));

  function pump() {
    clearTimeout(sendTimer);
    sendTimer = setTimeout(() => close('ACK timeout'), 15000);
    while (tx && tx.sent < tx.bytes.length && tx.sent - tx.ack < WINDOW * CHUNK) {
      const chunk = tx.bytes.subarray(tx.sent, tx.sent + CHUNK);
      const frame = new DataView(new ArrayBuffer(12 + chunk.length));
      frame.setUint32(0, txId);
      frame.setUint32(4, tx.sent);
      frame.setUint32(8, tx.bytes.length);
      new Uint8Array(frame.buffer, 12).set(chunk);
      tx.sent += chunk.length;
      channel.send(frame.buffer);
    }
  }

  channel.onmessage = ({ data }) => {
    try {
      if (stopped) return;
      if (!(data instanceof ArrayBuffer) || data.byteLength < 8) return close('Bad frame');
      const frame = new DataView(data);
      const id = frame.getUint32(0),
        offset = frame.getUint32(4);
      if (data.byteLength === 8) {
        if (!tx || id !== txId || offset !== Math.min(tx.ack + CHUNK, tx.bytes.length) || offset > tx.sent)
          return close('Unexpected ACK');
        tx.ack = offset;
        if (offset < tx.bytes.length) return pump();
        clearTimeout(sendTimer);
        txId = (txId + 1) >>> 0;
        tx.resolve();
        tx = undefined;
        return;
      }
      if (data.byteLength <= 12 || id !== rxId || offset !== (rx?.offset ?? 0)) return close('Bad sequence');
      const size = frame.getUint32(8);
      if (
        size > MAX ||
        (rx && rx.bytes.length !== size) ||
        data.byteLength - 12 !== Math.min(CHUNK, size - offset)
      )
        return close('Bad length');
      rx ??= { bytes: new Uint8Array(size), offset: 0 };
      rx.bytes.set(new Uint8Array(data, 12), offset);
      rx.offset += data.byteLength - 12;
      clearTimeout(receiveTimer);
      const ack = new DataView(new ArrayBuffer(8));
      ack.setUint32(0, id);
      ack.setUint32(4, rx.offset);
      channel.send(ack.buffer);
      if (rx.offset === size) {
        const message = rx.bytes;
        rx = undefined;
        rxId = (rxId + 1) >>> 0;
        receive(message);
      } else receiveTimer = setTimeout(() => close('Receive timeout'), 15000);
    } catch {
      close('Frame processing failed');
    }
  };

  /** @param {Uint8Array} bytes @returns {Promise<void>} */
  async function send(bytes) {
    if (stopped || channel.readyState !== 'open') throw Error('Channel not open');
    if (tx) throw Error('Send already pending');
    if (!bytes.length || bytes.length > MAX) throw Error('Invalid message size');
    return new Promise((resolve, reject) => {
      tx = { bytes, sent: 0, ack: 0, resolve, reject };
      try {
        pump();
      } catch {
        close('Send failed');
      }
    });
  }
  return { send, close };
}

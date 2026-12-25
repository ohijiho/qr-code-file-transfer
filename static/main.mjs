import { uint8Array, base64ToBytes, bytesToBase64, taeq } from "./util.mjs";
import {
  ByteSplitStream,
  ChunkwiseJSONParseStream,
  NullSeparatedJSONStringifyStream,
  ChecksumStream,
} from "./stream.mjs";
import { Cipher } from "./crypto.mjs";
import {
  DataChannelBackPressureReadableStream,
  DataChannelBackPressureWritableStream,
  DataChannelDuplex,
} from "./webrtc.mjs";

export class ControlSocket {
  /** @type RTCPeerConnection */
  #pc;
  #dh;
  #key;
  #checkPubkey;
  #writer;
  #readable;
  #recvQueue;
  #endPromise;
  #fileMap;
  #chanIdCounter;

  constructor(pc, dh, pubkey) {
    this.#pc = pc;
    this.#dh = dh;
    const queue = new TransformStream();
    this.#recvQueue = {
      reader: queue.readable.getReader(),
      writer: queue.writable.getWriter(),
    };
    this.#checkPubkey = pubkey ? uint8Array(pubkey) : null;
    this.#fileMap = new Map();
    this.#chanIdCounter = 10;
    if (this.#pc.localDescription.type === "answer") this.#chanIdCounter++;
  }

  async start() {
    const cipher = await this.#handshake();
    const dc = this.#pc.createDataChannel("control", {
      negotiated: true,
      id: 1,
    });
    const duplex = new DataChannelDuplex(this.#pc, dc);

    const sendStream = new NullSeparatedJSONStringifyStream();
    this.#writer = sendStream.writable.getWriter();
    this.#readable = duplex.readable
      .pipeThrough(cipher.createDecryptStream())
      .pipeThrough(new ByteSplitStream(0))
      .pipeThrough(new ChunkwiseJSONParseStream());
    this.#endPromise = Promise.all([
      sendStream.readable
        .pipeThrough(cipher.createEncryptStream())
        .pipeTo(duplex.writable),
      this.#recvLoop(),
    ]);
  }

  async #recvLoop() {
    for await (const obj of this.#readable.values()) {
      switch (obj.type) {
        case "sendFile":
          if (this.#fileMap.has(obj.id))
            throw new Error(`duplicate id: ${obj.id}`);
          const d = {
            metadata: obj.metadata,
            channelId: obj.channelId,
            iv: obj.iv,
            checksum: undefined,
            resolveChecksum: undefined,
          };
          d.checksum = new Promise((resolve) => {
            d.resolveChecksum = resolve;
          });
          this.#fileMap.set(obj.id, d);
          await this.#recvQueue.writer.write(obj.id);
          break;
        case "checksum":
          const file = this.#fileMap.get(obj.id);
          if (!file) throw new Error(`no such id: ${obj.id}`);
          file.resolveChecksum(obj.checksum);
          break;
        default:
          throw new Error(`unknown command: ${obj.type}`);
      }
    }
  }

  async #genProof(pubkey, challenge) {
    const key = uint8Array(
      await window.crypto.subtle.exportKey("raw", this.#key),
    );
    const pk = uint8Array(pubkey);
    challenge = uint8Array(challenge);
    const buf = new Uint8Array(
      key.byteLength + pk.byteLength + challenge.byteLength,
    );
    buf.set(key, 0);
    buf.set(pk, key.byteLength);
    buf.set(challenge, key.byteLength + pk.byteLength);

    return uint8Array(await window.crypto.subtle.digest("SHA-256", buf));
  }

  async #handshake() {
    const dc = this.#pc.createDataChannel("handshake", {
      negotiated: true,
      id: 0,
    });

    const { readable, writable } = new DataChannelDuplex(this.#pc, dc);

    const reader = readable.getReader();
    const writer = writable.getWriter();

    await writer.write(await this.#dh.publicKey);
    const pk = uint8Array((await reader.read()).value);

    if (this.#checkPubkey && !taeq(pk, this.#checkPubkey))
      throw new Error("wrong public key");

    this.#key = await this.#dh.deriveKey(pk);
    const cipher = new Cipher(this.#key);

    await writer.write(cipher.iv);

    const { value: iv } = await reader.read();
    cipher.initDecrypt(iv);

    const myChallenge = window.crypto.getRandomValues(new Uint8Array(32));
    await writer.write(myChallenge);

    const { value: peerChallenge } = await reader.read();

    await writer.write(await this.#genProof(pk, peerChallenge));

    const { value: peerResponse } = await reader.read();

    if (
      !taeq(
        uint8Array(peerResponse),
        await this.#genProof(await this.#dh.publicKey, myChallenge),
      )
    )
      throw new Error("challenge failed");

    await writer.close();

    return cipher;
  }

  async sendFile(metadata, stream) {
    const cipher = new Cipher(this.#key);
    const id = window.crypto.randomUUID();
    const channelId = this.#chanIdCounter;
    this.#chanIdCounter += 2;

    const writable = new DataChannelBackPressureWritableStream(
      this.#pc,
      channelId,
    );

    await this.#writer.write({
      type: "sendFile",
      id,
      channelId,
      metadata,
      iv: bytesToBase64(cipher.iv),
    });

    const cksumS = new ChecksumStream();
    const cksumWriter = cksumS.getWriter();

    const ts = new TransformStream({
      transform: async (chunk, controller) => {
        await cksumWriter.write(chunk);
        controller.enqueue(chunk);
      },
      flush: async () => {
        await cksumWriter.close();
      },
    });

    return stream
      .pipeThrough(ts)
      .pipeThrough(cipher.createEncryptStream())
      .pipeTo(writable)
      .then(() => cksumS.digest)
      .then((checksum) =>
        this.#writer.write({
          type: "checksum",
          id,
          checksum: bytesToBase64(checksum),
        }),
      );
  }

  async recvFile() {
    const { value: id } = await this.#recvQueue.reader.read();
    const d = this.#fileMap.get(id);
    if (!d) throw new Error(`no such id: ${id}`);

    const readable = new DataChannelBackPressureReadableStream(
      this.#pc,
      d.channelId,
    );

    const cipher = new Cipher(this.#key);
    cipher.initDecrypt(base64ToBytes(d.iv));

    const cksumS = new ChecksumStream();
    const cksumWriter = cksumS.getWriter();

    const ts = new TransformStream({
      transform: async (chunk, controller) => {
        await cksumWriter.write(chunk);
        controller.enqueue(chunk);
      },
      flush: async () => {
        await cksumWriter.close();
        const a = uint8Array(await cksumS.digest);
        const b = base64ToBytes(await d.checksum);
        if (!taeq(a, b)) {
          throw new Error(
            `wrong checksum: '${bytesToBase64(a)}' != '${bytesToBase64(b)}'`,
          );
        }
      },
    });
    readable.pipeThrough(cipher.createDecryptStream()).pipeThrough(ts);
    return {
      metadata: d.metadata,
      readable: ts.readable,
    };
  }
}

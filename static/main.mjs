import {
  uint8Array,
  base64ToBytes,
  bytesToBase64,
  taeq,
  textEncoder,
} from "./util.mjs";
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
  }

  async start() {
    const cipher = await this.#handshake();
    const dc = this.#pc.createDataChannel("control", {
      negotiated: true,
      id: 1,
    });
    const duplex = new DataChannelDuplex(dc);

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

  /**
   * The proof covers the role of the side sending it, so the two ends always
   * send different hashes and a proof echoed back to its sender is rejected.
   */
  async #genProof(role, hostPubkey, guestPubkey, challenge) {
    const key = await window.crypto.subtle.exportKey("raw", this.#key);
    const data = await new Blob([
      textEncoder.encode(`qr-code-file-transfer handshake ${role}\0`),
      key,
      hostPubkey,
      guestPubkey,
      challenge,
    ]).arrayBuffer();

    return uint8Array(await window.crypto.subtle.digest("SHA-256", data));
  }

  async #handshake() {
    const dc = this.#pc.createDataChannel("handshake", {
      negotiated: true,
      id: 0,
    });

    const { readable, writable } = new DataChannelDuplex(dc);

    const reader = readable.getReader();
    const writer = writable.getWriter();

    const myPk = uint8Array(await this.#dh.publicKey);
    await writer.write(myPk);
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

    const peerChallenge = uint8Array((await reader.read()).value);
    if (peerChallenge.byteLength !== myChallenge.byteLength)
      throw new Error("invalid challenge");

    // The guest is the side that got the host's public key from the QR code.
    const isGuest = this.#checkPubkey !== null;
    const [myRole, peerRole] = isGuest ? ["guest", "host"] : ["host", "guest"];
    const [hostPk, guestPk] = isGuest ? [pk, myPk] : [myPk, pk];

    await writer.write(
      await this.#genProof(myRole, hostPk, guestPk, peerChallenge),
    );

    const { value: peerResponse } = await reader.read();

    if (
      !taeq(
        uint8Array(peerResponse),
        await this.#genProof(peerRole, hostPk, guestPk, myChallenge),
      )
    )
      throw new Error("challenge failed");

    await writer.close();

    return cipher;
  }

  async sendFile(metadata, stream) {
    const cipher = new Cipher(this.#key);
    const id = window.crypto.randomUUID();
    const channelId = Math.floor(Math.random() * 65534);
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
    const [s1, s2] = stream.tee();
    const cksumS = new ChecksumStream();
    const checksumSent = s2
      .pipeTo(cksumS)
      .then(() => cksumS.digest)
      .then((checksum) =>
        this.#writer.write({
          type: "checksum",
          id,
          checksum: bytesToBase64(checksum),
        }),
      );
    const fileSent = s1
      .pipeThrough(cipher.createEncryptStream())
      .pipeTo(writable);
    return {
      fileSent,
      checksumSent,
    };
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
    const [s1, s2] = readable.pipeThrough(cipher.createDecryptStream()).tee();
    const cksumS = new ChecksumStream();
    const cp = s2.pipeTo(cksumS).then(() => cksumS.digest);
    const ts = new TransformStream({
      async flush() {
        const [a, b] = await Promise.all([
          cp.then(uint8Array),
          base64ToBytes(await d.checksum),
        ]);
        if (!taeq(a, b)) {
          throw new Error(
            `wrong checksum: '${bytesToBase64(a)}' != '${bytesToBase64(b)}'`,
          );
        }
      },
    });
    s1.pipeTo(ts.writable).catch(() => {});
    return {
      metadata: d.metadata,
      readable: ts.readable,
    };
  }
}

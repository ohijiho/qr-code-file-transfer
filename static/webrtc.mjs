import { uint8Array } from "./util.mjs";

class HTTPError extends Error {
  constructor(res, msg) {
    super(msg ?? `${res.status} ${res.statusText}`);
    this.res = res;
    this.status = res.status;
  }
}

function createRTCPeerConnection() {
  return new RTCPeerConnection({
    iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
  });
}

async function establishRTCPeerConnection(url, isOfferer) {
  const pc = createRTCPeerConnection();
  const ws = new WebSocket(url);

  const dc = pc.createDataChannel("initiation", {
    negotiated: true,
    id: 2,
  });

  return new Promise((resolve, reject) => {
    const candidates = [];
    const remoteCandidates = [];

    let peerJoined = false;

    const sendCandidate = (candidate) => {
      ws.send(
        JSON.stringify({
          type: "ice",
          candidate: candidate?.toJSON(),
        }),
      );
    };

    const addCandidate = async (candidate) => {
      await pc.addIceCandidate(candidate);
    };

    const flushRemoteCandidates = async () => {
      for (const candidate of remoteCandidates) {
        await addCandidate(candidate);
      }
      remoteCandidates.length = 0;
    };

    const doOffer = async () => {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      ws.send(
        JSON.stringify({
          type: "offer",
          sdp: pc.localDescription.sdp,
        }),
      );
    };

    const handleOffer = async (sdp) => {
      await pc.setRemoteDescription({
        type: "offer",
        sdp,
      });
      await flushRemoteCandidates();
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      ws.send(
        JSON.stringify({
          type: "answer",
          sdp: pc.localDescription.sdp,
        }),
      );
    };

    const handleAnswer = async (sdp) => {
      await pc.setRemoteDescription({
        type: "answer",
        sdp,
      });
      await flushRemoteCandidates();
    };

    pc.onicecandidate = ({ candidate }) => {
      if (peerJoined) {
        sendCandidate(candidate);
      } else {
        candidates.push(candidate);
      }
    };

    pc.onicecandidateerror = (err) => {
      console.error(err);
    };

    ws.onerror = (err) => {
      reject(err);
    };

    ws.onmessage = async ({ data }) => {
      try {
        const obj = JSON.parse(data);
        switch (obj.type) {
          case "peer-joined":
            for (const candidate of candidates) {
              sendCandidate(candidate);
            }

            candidates.length = 0;

            if (isOfferer) doOffer();

            peerJoined = true;
            break;
          case "ice":
            if (pc.remoteDescription) {
              await addCandidate(obj.candidate);
            } else {
              remoteCandidates.push(obj.candidate);
            }
            break;
          case "offer":
            if (isOfferer) throw new Error("Unexpected offer from peer");
            await handleOffer(obj.sdp);
            break;
          case "answer":
            if (!isOfferer) throw new Error("Unexpected answer from peer");
            await handleAnswer(obj.sdp);
            break;
          default:
            console.warn(obj);
            break;
        }
      } catch (err) {
        reject(err);
      }
    };

    pc.onconnectionstatechange = () => {
      if (
        pc.connectionState === "connected" ||
        pc.connectionState === "completed"
      ) {
        resolve(pc);
      }
    };
  }).finally(() => {
    ws.close();
    dc.close();
  });
}

export const Host = {
  async open() {
    const res = await fetch("https://signal.snomiao.com/room", {
      method: "POST",
    });

    if (!res.ok) throw new HTTPError(res);

    return (await res.json()).ws;
  },
  async accept(url) {
    return establishRTCPeerConnection(url, true);
  },
  async connect(url) {
    return establishRTCPeerConnection(url, false);
  },
};

export class DataChannelDuplex {
  #pc;
  #readable;
  #writable;
  #connectionStateChangeHandler;

  /**
   * @param {RTCPeerConnection} pc
   * @param {RTCDataChannel} dc
   * */
  constructor(pc, dc) {
    this.#pc = pc;
    const errorPromise = new Promise((_resolve, reject) => {
      dc.onerror = ({ error }) => {
        reject(error);
      };
      this.#connectionStateChangeHandler = () => {
        if (pc.connectionState === "failed")
          reject(new Error("connection lost"));
      };
      pc.addEventListener(
        "connectionstatechange",
        this.#connectionStateChangeHandler,
      );
    });

    errorPromise.finally(() => {
      this.#removeListener();
    });

    let resolveBuffer = null;

    this.#readable = new ReadableStream({
      start: (controller) => {
        errorPromise.catch((err) => {
          controller.error(err);
        });

        dc.onmessage = ({ data }) => {
          controller.enqueue(data);
        };

        dc.onclose = () => {
          try {
            controller.close();
          } finally {
            this.#removeListener();
          }
        };
      },
      cancel: () => {
        dc.close();
      },
    });

    this.#writable = new WritableStream({
      start: async (controller) => {
        errorPromise.catch((err) => {
          controller.error(err);
        });

        dc.onbufferedamountlow = () => {
          if (resolveBuffer) resolveBuffer();
        };

        await Promise.race([
          new Promise((resolve) => {
            dc.onopen = () => {
              resolve();
            };
          }),
          errorPromise,
        ]);
      },
      write: async (chunk) => {
        if (dc.bufferedAmount > dc.bufferedAmountLowThreshold) {
          await Promise.race([
            new Promise((resolve) => {
              resolveBuffer = resolve;
            }),
            errorPromise,
          ]);
          resolveBuffer = null;
        }

        dc.send(chunk);
      },
      close: () => {
        dc.close();
      },
      abort: () => {
        dc.close();
      },
    });
  }

  #removeListener() {
    this.#pc.removeEventListener(
      "connectionstatechange",
      this.#connectionStateChangeHandler,
    );
  }

  /** @return ReadableStream */
  get readable() {
    return this.#readable;
  }
  /** @return WritableStream */
  get writable() {
    return this.#writable;
  }
}

export class DataChannelBackPressureWritableStream extends WritableStream {
  /** @type RTCDataChannel */
  #dc;
  /** @type ReadableWritablePair */
  #duplex;
  /** @type WritableStreamDefaultWriter */
  #writer;
  /** @type number */
  #credit;
  #resolveCredit;

  /** @type number */
  #maxMessageSize;

  /**
   * @param {RTCPeerConnection} pc
   * @param {number} id
   */
  constructor(pc, id, bufferedAmountLowThreshold) {
    super({
      write: async (chunk) => {
        try {
          chunk = uint8Array(chunk);
          await this.#write(chunk);
        } catch (e) {
          await this.#writer.abort(e);
          throw e;
        }
      },
      close: async () => {
        try {
          await this.#waitCredit();
          await this.#writer.write("EOF");
        } catch (e) {
          await this.#writer.abort(e);
          throw e;
        }
      },
      abort: async (reason) => {
        try {
          await this.#writer.write(`ABORT ${reason}`);
        } finally {
          await this.#writer.abort(reason);
        }
      },
    });

    this.#maxMessageSize = pc.sctp.maxMessageSize;

    this.#dc = pc.createDataChannel(`stream-${id}-write`, {
      negotiated: true,
      id,
    });
    this.#dc.bufferedAmountLowThreshold =
      bufferedAmountLowThreshold ?? this.#maxMessageSize * 2;

    this.#duplex = new DataChannelDuplex(pc, this.#dc);

    this.#credit = 0;

    this.#resolveCredit = () => {};

    (async () => {
      for await (const msg of this.#duplex.readable.values()) {
        this.#handleMessage(msg);
      }
      this.#writer.close();
    })().catch((err) => {
      this.#writer.close();
      throw err;
    });

    this.#writer = this.#duplex.writable.getWriter();
  }

  /** @param {Uint8Array} chunk */
  async #write(chunk) {
    while (chunk.byteLength !== 0) {
      await this.#waitCredit();

      const msgSize = Math.min(
        chunk.byteLength,
        this.#maxMessageSize,
        this.#credit,
      );
      const msg = new Uint8Array(chunk.buffer, chunk.byteOffset, msgSize);
      chunk = new Uint8Array(
        chunk.buffer,
        chunk.byteOffset + msgSize,
        chunk.byteLength - msgSize,
      );

      await this.#writer.write(msg);
      this.#credit -= msgSize;
    }
  }

  async #waitCredit() {
    if (this.#credit === 0) {
      await Promise.race([
        new Promise((resolve) => {
          this.#resolveCredit = resolve;
        }),
        this.#writer.closed,
      ]);
    }
  }

  async #handleMessage(data) {
    if (typeof data !== "string") {
      throw new Error("Invalid back-pressure message from peer");
    }
    const i = data.indexOf(" ");
    if (i == -1) {
      throw new Error("Invalid back-pressure message from peer");
    }
    const cmd = data.substring(0, i);
    const param = data.substring(i + 1);
    switch (cmd) {
      case "CREDIT":
        const amount = Number.parseInt(param);
        if (Number.isNaN(amount)) {
          throw new Error("Invalid back-pressure message from peer");
        }
        this.#credit += amount;
        this.#resolveCredit();
        break;
      case "CANCEL":
        throw new Error(`Stream canceled: ${param}`);
      default:
        throw new Error("Invalid back-pressure message from peer");
    }
  }
}

export class DataChannelBackPressureReadableStream extends ReadableStream {
  /** @type RTCDataChannel */
  #dc;
  /** @type ReadableWritablePair */
  #duplex;
  /** @type WritableStreamDefaultWriter */
  #writer;
  /** @type ReadableStreamDefaultReader */
  #reader;
  /** @type number */
  #credit;

  /**
   * @param {RTCPeerConnection} pc
   * @param {number} id
   */
  constructor(pc, id, highWaterMark = 16 * 1024 * 1024) {
    super(
      {
        pull: async (controller) => {
          try {
            if (this.#credit < controller.desiredSize * 0.5) {
              await this.#sendCredit(controller.desiredSize - this.#credit);
            }

            const { value: msg } = await this.#reader.read();

            if (msg === "EOF") {
              controller.close();
              await this.#writer.close();
              return;
            }

            if (!msg) {
              throw new Error("Peer connection lost");
            }

            if (typeof msg === "string")
              throw new Error(`Error from peer: ${msg}`);

            const data = uint8Array(msg);

            this.#credit -= data.byteLength;
            if (this.#credit < 0) throw new Error("Flooding");

            controller.enqueue(msg);
          } catch (e) {
            await this.#reader.cancel(e);
            throw e;
          }
        },
        cancel: async (reason) => {
          try {
            await this.#writer.write(`CANCEL ${reason}`);
          } finally {
            await this.#reader.cancel(reason);
          }
        },
      },
      new ByteLengthQueuingStrategy({
        highWaterMark,
      }),
    );

    this.#dc = pc.createDataChannel(`stream-${id}-read`, {
      negotiated: true,
      id,
    });
    this.#duplex = new DataChannelDuplex(pc, this.#dc);
    this.#reader = this.#duplex.readable.getReader();
    this.#writer = this.#duplex.writable.getWriter();
    this.#credit = 0;
  }

  async #sendCredit(amount) {
    this.#credit += amount;
    await this.#writer.write(`CREDIT ${amount}`);
  }
}

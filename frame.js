/**
 * 帧编解码。
 *
 * 帧格式（见 shared/protocol.md 1.2 节）：
 *   +----------------------+----------------------------+
 *   | length : uint32 BE   | payload : UTF-8 JSON       |
 *   +----------------------+----------------------------+
 *   length 不含自身 4 字节，范围 1 .. MAX_FRAME_SIZE。
 */

import { MAX_FRAME_SIZE, ERR } from './constants.js';

/** 协议层错误，携带协议错误码，供上层决定是否断开连接 */
export class ProtocolError extends Error {
  /**
   * @param {number} code 协议错误码（见 constants.ERR）
   * @param {string} message 可读描述
   */
  constructor(code, message) {
    super(message);
    this.name = 'ProtocolError';
    this.code = code;
  }
}

/**
 * 把一个对象编码成帧。
 * @param {object} obj 必须是可 JSON 序列化的对象
 * @returns {Buffer}
 */
export function encodeFrame(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  if (body.length === 0) {
    throw new ProtocolError(ERR.BAD_FRAME, 'frame payload is empty');
  }
  if (body.length > MAX_FRAME_SIZE) {
    throw new ProtocolError(
      ERR.PAYLOAD_TOO_LARGE,
      `frame payload ${body.length} bytes exceeds limit ${MAX_FRAME_SIZE}`,
    );
  }
  const head = Buffer.allocUnsafe(4);
  head.writeUInt32BE(body.length, 0);
  return Buffer.concat([head, body], 4 + body.length);
}

/**
 * 流式帧解码器：把任意切分的 TCP 字节流还原成对象序列。
 *
 * - 半包：不足一帧时保留缓冲，等下一次 push
 * - 粘包：一次 push 里含多帧时全部解出
 * - 超限：抛出 ProtocolError(PAYLOAD_TOO_LARGE)，调用方应断开连接
 */
export class FrameDecoder {
  /** @type {Buffer} */
  #buf = Buffer.alloc(0);
  /** @type {number} */
  #maxSize;

  constructor(maxSize = MAX_FRAME_SIZE) {
    this.#maxSize = maxSize;
  }

  /** 当前缓冲中尚未消费的字节数 */
  get pendingBytes() {
    return this.#buf.length;
  }

  /**
   * 追加一段字节，返回本次能解出的所有消息。
   * @param {Buffer} chunk
   * @returns {object[]}
   */
  push(chunk) {
    if (!Buffer.isBuffer(chunk)) {
      throw new TypeError('FrameDecoder.push expects a Buffer');
    }
    this.#buf = this.#buf.length === 0 ? chunk : Buffer.concat([this.#buf, chunk]);
    return this.#drain();
  }

  /** 丢弃缓冲（连接关闭时调用） */
  reset() {
    this.#buf = Buffer.alloc(0);
  }

  /** @returns {object[]} */
  #drain() {
    /** @type {object[]} */
    const out = [];

    while (this.#buf.length >= 4) {
      const len = this.#buf.readUInt32BE(0);

      if (len === 0) {
        throw new ProtocolError(ERR.BAD_FRAME, 'frame length is zero');
      }
      if (len > this.#maxSize) {
        throw new ProtocolError(
          ERR.PAYLOAD_TOO_LARGE,
          `frame length ${len} exceeds limit ${this.#maxSize}`,
        );
      }
      if (this.#buf.length < 4 + len) {
        break; // 半包，等待更多数据
      }

      const payload = this.#buf.subarray(4, 4 + len);
      this.#buf = this.#buf.subarray(4 + len);

      let obj;
      try {
        obj = JSON.parse(payload.toString('utf8'));
      } catch {
        throw new ProtocolError(ERR.BAD_FRAME, 'frame payload is not valid JSON');
      }
      if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
        throw new ProtocolError(ERR.BAD_FRAME, 'frame payload must be a JSON object');
      }
      out.push(obj);
    }

    return out;
  }
}

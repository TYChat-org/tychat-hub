/**
 * 测试用 TCP 客户端。仅在 server/test 下使用。
 */

import net from 'node:net';

import { FrameDecoder, encodeFrame } from '../../frame.js';
import { makeEnvelope } from '../../proto.js';

/**
 * @typedef {{type:string, resolve:Function, timer:NodeJS.Timeout}} Waiter
 */

export class TestClient {
  /** @type {import('node:net').Socket} */
  socket;
  decoder = new FrameDecoder();
  /** @type {object[]} 未消费的帧 */
  #queue = [];
  /** @type {Waiter[]} */
  #waiters = [];
  closed = false;
  /** @type {Promise<void>|null} */
  #closePromise = null;

  constructor(port, host = '127.0.0.1') {
    this.socket = net.connect({ port, host });

    this.socket.on('data', (chunk) => {
      let frames;
      try {
        frames = this.decoder.push(chunk);
      } catch (err) {
        this.#failAll(err);
        return;
      }
      for (const env of frames) this.#dispatch(env);
    });

    this.socket.on('error', () => {
      /* 关闭后仍会触发，忽略 */
    });

    this.#closePromise = new Promise((resolve) => {
      this.socket.on('close', () => {
        this.closed = true;
        this.#failAll(new Error('连接已关闭'));
        resolve();
      });
    });
  }

  #dispatch(env) {
    const idx = this.#waiters.findIndex((w) => w.type === env.type);
    if (idx >= 0) {
      const [w] = this.#waiters.splice(idx, 1);
      clearTimeout(w.timer);
      w.resolve(env);
      return;
    }
    this.#queue.push(env);
  }

  #failAll(err) {
    for (const w of this.#waiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(err);
    }
  }

  /**
   * 等待某类型的帧。
   * @param {string} type
   * @param {number} [ms]
   */
  waitFor(type, ms = 3000) {
    const idx = this.#queue.findIndex((e) => e.type === type);
    if (idx >= 0) {
      const [env] = this.#queue.splice(idx, 1);
      return Promise.resolve(env);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.#waiters.findIndex((w) => w.type === type);
        if (i >= 0) this.#waiters.splice(i, 1);
        reject(new Error(`等待 ${type} 超时（${ms}ms）`));
      }, ms);
      this.#waiters.push({ type, resolve, reject, timer });
    });
  }

  /** 等待连接被对端关闭 */
  waitClose(ms = 3000) {
    if (this.closed) return Promise.resolve();
    return Promise.race([
      this.#closePromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('等待关闭超时')), ms)),
    ]);
  }

  /** 直接发一个信封 */
  sendEnv(partial) {
    this.socket.write(encodeFrame(makeEnvelope(partial)));
  }

  /** 发送 hello */
  hello(name, ver = 1) {
    this.sendEnv({ type: 'hello', body: { ver, name } });
  }

  /** 发送 auth.join */
  join(invite) {
    this.sendEnv({ type: 'auth.join', body: { invite } });
  }

  /** hello → welcome → auth.join → auth.ok */
  async login(name, invite) {
    this.hello(name);
    await this.waitFor('welcome');
    this.join(invite);
    return this.waitFor('auth.ok');
  }

  destroy() {
    try {
      this.socket.destroy();
    } catch {
      /* ignore */
    }
  }
}

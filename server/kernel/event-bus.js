/**
 * 服务端事件总线（XPR-Server S3）。
 *
 * - 发布是**非阻塞入队**（setImmediate 派发），主路径不被订阅者拖住；
 * - 只派发给订阅了该主题的插件；未订阅主题发布即丢弃；
 * - 单个订阅者抛异常只记录，不打断其它订阅者；
 * - 队列上限 512，超限丢最旧。
 */

export class ServerEventBus {
  /** @type {Map<string, Set<{pluginId:string, fn:Function}>>} */
  #handlers = new Map();
  /** @type {{topic:string, payload:any}[]} */
  #queue = [];
  #scheduled = false;
  #dropped = 0;
  /** @type {any} */
  #logger;

  static MAX_QUEUE = 512;

  constructor({ logger = null } = {}) {
    this.#logger = logger;
  }

  get dropped() {
    return this.#dropped;
  }

  /**
   * @param {string} pluginId
   * @param {string} topic
   * @param {(payload:any)=>void} fn
   * @returns {()=>void} 取消订阅
   */
  on(pluginId, topic, fn) {
    if (!this.#handlers.has(topic)) this.#handlers.set(topic, new Set());
    const record = { pluginId, fn };
    this.#handlers.get(topic).add(record);
    return () => {
      const set = this.#handlers.get(topic);
      if (set) set.delete(record);
    };
  }

  /** 取消某插件在某主题上的全部订阅 */
  off(pluginId, topic) {
    const set = this.#handlers.get(topic);
    if (!set) return;
    for (const record of [...set]) {
      if (record.pluginId === pluginId) set.delete(record);
    }
  }

  /** 插件停用/卸载时调用：移除它的所有订阅 */
  unsubscribePlugin(pluginId) {
    for (const set of this.#handlers.values()) {
      for (const record of [...set]) {
        if (record.pluginId === pluginId) set.delete(record);
      }
    }
  }

  /** 某主题的订阅数（诊断用） */
  subscriberCount(topic) {
    return this.#handlers.get(topic)?.size ?? 0;
  }

  /**
   * 发布一条事件：入队，下一轮事件循环派发。
   * @param {string} topic
   * @param {any} payload
   */
  publish(topic, payload) {
    const set = this.#handlers.get(topic);
    if (!set || set.size === 0) return; // 无人订阅：直接丢弃

    if (this.#queue.length >= ServerEventBus.MAX_QUEUE) {
      this.#queue.shift(); // 丢最旧
      this.#dropped++;
    }
    this.#queue.push({ topic, payload });

    if (!this.#scheduled) {
      this.#scheduled = true;
      setImmediate(() => this.flush());
    }
  }

  /** 立即派发当前队列（测试与关闭时用） */
  flushNow() {
    this.#scheduled = false;
    const snapshot = this.#queue;
    this.#queue = [];

    for (const ev of snapshot) {
      const set = this.#handlers.get(ev.topic);
      if (!set) continue;

      for (const record of set) {
        try {
          record.fn(ev.payload);
        } catch (err) {
          this.#logger?.error?.(
            `[xprs] 事件 ${ev.topic} 订阅者 ${record.pluginId} 异常：${err?.message ?? err}`,
          );
        }
      }
    }
  }

  flush() {
    this.flushNow();
  }
}

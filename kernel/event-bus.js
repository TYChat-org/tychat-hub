/**
 * 服务端事件总线（XPR-Server S3，2026-12-16 评审修复）。
 *
 * - 发布**非阻塞入队**（setImmediate 派发），主路径不被订阅者拖住；
 * - 只派发给订阅了该主题的插件；未订阅主题发布即丢弃；
 * - **异步/同步异常都只记录并上报，不影响其它订阅者，也不会变成
 *   unhandledRejection 拖垮 Hub**；
 * - **快照隔离**：每个订阅者拿到的是 payload 的克隆，无法靠引用改到
 *   内核对象或其它订阅者的对象；
 * - 队列上限 512，超限丢最旧并记警告（不再静默），`dropped` 可诊断。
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
  /** @type {((e:{pluginId:string|null, topic:string, message:string})=>void)|null} */
  #onError;
  #dropWarned = false;

  static MAX_QUEUE = 512;

  constructor({ logger = null, onError = null } = {}) {
    this.#logger = logger;
    this.#onError = onError;
  }

  get dropped() {
    return this.#dropped;
  }

  /**
   * @param {string} pluginId
   * @param {string} topic
   * @param {(payload:any)=>any} fn 可以是 async；reject 会被抓住并上报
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

    // 快照隔离：订阅者拿到的是克隆，无法靠引用改到内核对象
    let snapshot;
    try {
      snapshot = structuredClone(payload);
    } catch (err) {
      this.#report(null, topic, `事件 payload 无法克隆，已丢弃：${err?.message ?? err}`);
      return;
    }

    if (this.#queue.length >= ServerEventBus.MAX_QUEUE) {
      this.#queue.shift(); // 丢最旧
      this.#dropped++;
      if (!this.#dropWarned || this.#dropped % 100 === 0) {
        this.#dropWarned = true;
        this.#logger?.warn?.(
          `[xprs] 事件队列已满（上限 ${ServerEventBus.MAX_QUEUE}），丢弃最旧事件；累计丢弃 ${this.#dropped}`,
        );
      }
    }
    this.#queue.push({ topic, payload: snapshot });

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

      for (const record of [...set]) {
        // 每个订阅者独立克隆：互相之间也不能靠引用污染
        let payload;
        try {
          payload = structuredClone(ev.payload);
        } catch {
          payload = ev.payload;
        }

        try {
          const ret = record.fn(payload);
          // 异步订阅者：reject 必须被抓住，否则在 Node 24 上会以
          // unhandledRejection 终止整个进程
          if (ret && typeof ret.then === 'function') {
            ret.then(undefined, (err) => this.#report(record.pluginId, ev.topic, err));
          }
        } catch (err) {
          this.#report(record.pluginId, ev.topic, err);
        }
      }
    }
  }

  flush() {
    this.flushNow();
  }

  /**
   * @param {string|null} pluginId
   * @param {string} topic
   * @param {any} err
   */
  #report(pluginId, topic, err) {
    const message = err?.message ?? String(err);
    this.#logger?.error?.(
      `[xprs] 事件 ${topic} 处理异常${pluginId ? `（订阅者 ${pluginId}）` : ''}：${message}`,
    );
    try {
      this.#onError?.({ pluginId, topic, message });
    } catch {
      /* 上报失败不影响派发 */
    }
  }
}

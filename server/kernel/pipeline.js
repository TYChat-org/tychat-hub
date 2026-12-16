/**
 * 服务端消息管道（XPR-Server S3）。
 *
 * 按 priority 升序询问参与插件：
 *   pass    继续下一个
 *   drop    立即终止，消息不落库 / 不广播
 *   replace 替换消息后继续
 *
 * 整条管道有总预算（默认 50 ms）：到期按 pass 放行，并忽略之后的回包。
 * 单个插件的回调抛异常或超时只记日志，不影响其它插件。
 *
 * 进程内插件是同步/异步 JS 函数，无法被抢占：若某个回调里写了同步死循环，
 * 整个 Hub 会被拖住——这是进程内形态的固有代价（见 docs/server-plugin-kernel.md）。
 */

/**
 * @typedef {{action:'pass'|'drop'|'replace', message?:any}} PipelineResult
 */

export class ServerPipeline {
  /** @type {Map<string, Map<string, {fn:Function, priority:number}>>} */
  #participants = new Map();
  /** @type {any} */
  #logger;

  constructor({ logger = null } = {}) {
    this.#logger = logger;
  }

  /**
   * @param {string} pluginId
   * @param {'inbound'|'outbound'} stage
   * @param {number} priority 小的先执行
   * @param {(message:any)=>PipelineResult|Promise<PipelineResult>} fn
   */
  register(pluginId, stage, priority, fn) {
    if (!this.#participants.has(stage)) this.#participants.set(stage, new Map());
    this.#participants.get(stage).set(pluginId, { fn, priority });
  }

  /** 插件停用/卸载时调用 */
  unregisterPlugin(pluginId) {
    for (const map of this.#participants.values()) map.delete(pluginId);
  }

  /** 某阶段的参与插件，按 priority 升序（同优先级按 id 稳定排序） */
  participants(stage) {
    const map = this.#participants.get(stage);
    if (!map) return [];
    return [...map.entries()]
      .map(([pluginId, v]) => ({ pluginId, fn: v.fn, priority: v.priority }))
      .sort((a, b) => a.priority - b.priority || a.pluginId.localeCompare(b.pluginId));
  }

  /**
   * 执行管道。
   * @param {'inbound'|'outbound'} stage
   * @param {any} message
   * @param {number} [budgetMs=50] 总预算
   * @returns {Promise<{action:'pass'|'drop'|'replace', message:any, decidedBy:string|null, timedOut:boolean}>}
   */
  async run(stage, message, budgetMs = 50) {
    const list = this.participants(stage);
    let current = message;
    let action = 'pass';
    let decidedBy = null;
    let timedOut = false;

    if (list.length === 0) {
      return { action, message: current, decidedBy, timedOut };
    }

    const deadline = Date.now() + Math.max(1, budgetMs);

    for (const p of list) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        timedOut = true;
        break; // 预算耗尽：按 pass 放行
      }

      try {
        const res = await raceTimeout(Promise.resolve().then(() => p.fn(current)), remaining);
        if (res && res.action === 'drop') {
          return { action: 'drop', message: current, decidedBy: p.pluginId, timedOut: false };
        }
        if (res && res.action === 'replace' && res.message && typeof res.message === 'object') {
          current = res.message;
          action = 'replace';
          decidedBy = p.pluginId;
        }
      } catch (err) {
        this.#logger?.warn?.(
          `[xprs] 管道插件 ${p.pluginId} 执行失败/超时，按 pass 继续：${err?.message ?? err}`,
        );
      }
    }

    return { action, message: current, decidedBy, timedOut };
  }
}

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @returns {Promise<T>}
 */
function raceTimeout(promise, ms) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`超时（${ms}ms）`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * 服务端消息管道（XPR-Server S3，2026-12-16 评审修复）。
 *
 * 按 priority 升序询问参与插件：
 *   pass    继续下一个
 *   drop    立即终止，消息不落库 / 不广播
 *   replace 用返回的新 message 替换后继续
 *
 * 整条管道有总预算（默认 50 ms）：到期按 pass 放行，并忽略之后的回包。
 * 单个插件的回调抛异常/超时/reject 只记录并上报，不影响其它插件。
 *
 * **快照隔离（评审修复）**：每个插件拿到的是 message 的独立克隆。
 * 插件返回 `pass` 时对入参做的任何修改都会被丢弃；只有显式返回
 * `{ action: 'replace', message }` 才生效。调用方传入的对象也不会被改动。
 */

/**
 * @typedef {{action:'pass'|'drop'|'replace', message?:any}} PipelineResult
 */

export class ServerPipeline {
  /** @type {Map<string, Map<string, {fn:Function, priority:number}>>} */
  #participants = new Map();
  /** @type {any} */
  #logger;
  /** @type {((e:{pluginId:string, stage:string, message:string})=>void)|null} */
  #onError;

  constructor({ logger = null, onError = null } = {}) {
    this.#logger = logger;
    this.#onError = onError;
  }

  /**
   * @param {string} pluginId
   * @param {'Inbound'|'Outbound'} stage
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
   * @param {'Inbound'|'Outbound'} stage
   * @param {any} message
   * @param {number} [budgetMs=50] 总预算
   * @returns {Promise<{action:'pass'|'drop'|'replace', message:any, decidedBy:string|null, timedOut:boolean}>}
   */
  async run(stage, message, budgetMs = 50) {
    const list = this.participants(stage);
    // 克隆输入：调用方的对象不会被插件直接改到
    let current = cloneMessage(message);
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

      // 每个插件独立副本：pass 时它改的东西不会被下一个插件或调用方看到
      const input = cloneMessage(current);

      try {
        const res = await raceTimeout(Promise.resolve().then(() => p.fn(input)), remaining);
        if (res && res.action === 'drop') {
          return { action: 'drop', message: cloneMessage(current), decidedBy: p.pluginId, timedOut: false };
        }
        if (res && res.action === 'replace' && res.message && typeof res.message === 'object') {
          // 只认显式 replace 返回的新对象
          current = cloneMessage(res.message);
          action = 'replace';
          decidedBy = p.pluginId;
        }
      } catch (err) {
        const msg = err?.message ?? String(err);
        this.#logger?.warn?.(
          `[xprs] 管道插件 ${p.pluginId} 执行失败/超时，按 pass 继续：${msg}`,
        );
        try {
          this.#onError?.({ pluginId: p.pluginId, stage, message: msg });
        } catch {
          /* ignore */
        }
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

/**
 * @param {any} value
 * @returns {any}
 */
function cloneMessage(value) {
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

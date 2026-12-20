/**
 * 进程外插件 SDK（XPR-Server S6）。
 *
 * 用法（插件入口 main.mjs，插件放在 ServerExPlugin/<id>/ 下）：
 *
 *   import { definePlugin } from '../_sdk/server-plugin.mjs';
 *
 *   definePlugin({
 *     async activate(host) {
 *       host.on('ChatMessageStored', (msg) => { ... });
 *       host.onPipeline('Inbound', (msg) => ({ action: 'pass' }));
 *     },
 *     async deactivate() {},
 *   });
 *
 * 协议：stdio NDJSON JSON-RPC 2.0（见 server/kernel/process-host.js）。
 * 生命周期由内核驱动：hello（核对 apiVersion 与清单声明）→ activate → event 通知 /
 * pipeline 请求 → deactivate；stdin 关闭即退出。
 */

import readline from 'node:readline';
import process from 'node:process';

/**
 * @param {{
 *   activate?: (host:any)=>any,
 *   deactivate?: ()=>any,
 * }} [impl]
 * @returns {any} host（供需要在模块顶层访问时使用）
 */
export function definePlugin(impl = {}) {
  let apiVersion = 0;
  /** @type {string[]} */
  let subscriptions = [];
  /** @type {string[]} */
  let pipelineStages = [];
  /** @type {Map<string, Function>} */
  const eventHandlers = new Map();
  /** @type {Map<string, Function>} */
  const pipelineHandlers = new Map();
  /** @type {Map<string, Function>} */
  const scheduleHandlers = new Map();
  let scheduleSeq = 0;

  let nextId = 1;
  /** @type {Map<number, {resolve:Function, reject:Function, timer:any}>} */
  const pending = new Map();

  const write = (obj) => {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  };

  const callHost = (method, args, timeoutMs = 5000) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`host.${method} 超时（${timeoutMs}ms）`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      write({ jsonrpc: '2.0', id, method: 'HostCall', params: { method, args } });
    });

  const host = {
    /** 内核在 hello 时告知的 apiVersion */
    get apiVersion() {
      return apiVersion;
    },

    /**
     * 注册事件处理函数。主题必须在清单 subscriptions 中声明。
     * @returns {()=>void} 取消订阅
     */
    on(topic, fn) {
      if (!subscriptions.includes(topic)) {
        throw new Error(`事件主题未在清单 subscriptions 中声明：${topic}`);
      }
      eventHandlers.set(topic, fn);
      return () => eventHandlers.delete(topic);
    },

    off(topic) {
      eventHandlers.delete(topic);
    },

    /**
     * 注册管道处理函数。阶段必须在清单 contributes.pipelines 中声明。
     * @param {'Inbound'|'Outbound'} stage
     * @param {(message:any)=>({action:string, message?:any}|void)} fn
     */
    onPipeline(stage, fn) {
      if (!pipelineStages.includes(stage)) {
        throw new Error(`管道阶段未在清单 contributes.pipelines 中声明：${stage}`);
      }
      pipelineHandlers.set(stage, fn);
    },

    info: () => callHost('Info', []),
    /**
     * 以系统身份发消息；opts.card 为只读卡片（{title, body, fields}）、opts.decor 为渲染装饰
     * （badges/fold/linkPreview，见 plugin-api §5）。
     */
    send: (channelId, text, opts = {}) => {
      const o = opts && typeof opts === 'object' ? opts : {};
      return callHost('Send', [channelId, text, o.card, o.decor]);
    },
    capabilities: () => callHost('Capabilities', []),

    log: {
      debug: (m) => callHost('LogDebug', [m]),
      info: (m) => callHost('LogInfo', [m]),
      warn: (m) => callHost('LogWarn', [m]),
      error: (m) => callHost('LogError', [m]),
    },

    store: {
      getChannel: (id) => callHost('StoreGetChannel', [id]),
      getUser: (id) => callHost('StoreGetUser', [id]),
      listChannels: () => callHost('StoreListChannels', []),
      listMembers: (channelId) => callHost('StoreListMembers', [channelId]),
      listMemberDetails: (channelId) => callHost('StoreListMemberDetails', [channelId]),
      listUserChannels: (userId) => callHost('StoreListUserChannels', [userId]),
      getFile: (fileId) => callHost('StoreGetFile', [fileId]),
      addFile: (record) => callHost('StoreAddFile', [record]),
      removeFile: (fileId) => callHost('StoreRemoveFile', [fileId]),
    },

    config: {
      get: (key) => callHost('ConfigGet', [key]),
      set: (key, value) => callHost('ConfigSet', [key, value]),
      template: () => callHost('ConfigTemplate', []),
    },

    /**
     * 注册定时任务（服务端 host.schedule，P2 §4.3）：到点内核发 ScheduleTick 请求，
     * SDK 调用这里的 handler。插件停用时内核自动清理；也可用 host.unschedule 主动取消。
     * @param {string} name 任务名（1–64 个 [A-Za-z0-9._-]）
     * @param {(payload:any, meta:{id:string,name:string,count:number})=>any} fn
     * @param {number} intervalMs 1000..86400000 的整数
     * @param {{once?:boolean,payload?:any,id?:string}} [opts]
     * @returns {string} 任务 id
     */
    schedule: (name, fn, intervalMs, opts = {}) => {
      if (typeof fn !== 'function') throw new TypeError('host.schedule 的 handler 必须是函数');
      const id = opts.id ? String(opts.id) : `s${++scheduleSeq}-${Date.now()}`;
      scheduleHandlers.set(id, fn);
      callHost('Schedule', [String(name || ''), Number(intervalMs), !!opts.once, id, opts.payload]).catch((err) => {
        scheduleHandlers.delete(id);
        process.stderr.write(`[xprs-sdk] host.schedule 注册失败：${err?.message ?? err}\n`);
      });
      return id;
    },
    unschedule: (id) => {
      const key = String(id || '');
      scheduleHandlers.delete(key);
      return callHost('Unschedule', [key]).catch(() => {});
    },
  };

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  async function handleRequest(msg) {
    switch (msg.method) {
      case 'Hello': {
        const p = msg.params ?? {};
        apiVersion = Number(p.apiVersion) || 0;
        subscriptions = Array.isArray(p.subscriptions) ? p.subscriptions : [];
        pipelineStages = Array.isArray(p.pipelines) ? p.pipelines.map((x) => x.stage) : [];
        return { apiVersion };
      }

      case 'Activate': {
        await impl.activate?.(host);
        return { ok: true };
      }

      case 'Deactivate': {
        await impl.deactivate?.();
        return { ok: true };
      }

      case 'Pipeline': {
        const { stage, message } = msg.params ?? {};
        const fn = pipelineHandlers.get(stage);
        if (!fn) return { action: 'pass' };
        const res = await fn(message);
        return res ?? { action: 'pass' };
      }

      case 'ScheduleTick': {
        const p = msg.params ?? {};
        const fn = scheduleHandlers.get(String(p.id));
        if (typeof fn !== 'function') return {};
        await fn(p.payload, { id: p.id, name: p.name, count: p.count });
        return {};
      }

      default:
        throw new Error(`未知方法：${msg.method}`);
    }
  }

  rl.on('line', (line) => {
    if (!line.trim()) return;

    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }

    // 响应（对我们发出请求的回包）
    if (msg.id !== undefined && msg.method === undefined) {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message ?? 'host 调用失败'));
      else p.resolve(msg.result);
      return;
    }

    // 内核发来的请求
    if (msg.id !== undefined && typeof msg.method === 'string') {
      handleRequest(msg).then(
        (result) => write({ jsonrpc: '2.0', id: msg.id, result }),
        (err) =>
          write({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32000, message: err?.message ?? String(err) },
          }),
      );
      return;
    }

    // 内核发来的通知（event）
    if (msg.method === 'Event') {
      const p = msg.params ?? {};
      const fn = eventHandlers.get(p.topic);
      if (!fn) return;
      try {
        const ret = fn(p.payload);
        if (ret && typeof ret.catch === 'function') {
          ret.catch((err) =>
            process.stderr.write(`[plugin] 事件 ${p.topic} 处理异常：${err?.message ?? err}\n`),
          );
        }
      } catch (err) {
        process.stderr.write(`[plugin] 事件 ${p.topic} 处理异常：${err?.message ?? err}\n`);
      }
    }
  });

  rl.on('close', () => {
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.resolve(undefined);
    }
    process.exit(0);
  });

  return host;
}

/**
 * 进程外插件 SDK（XPR-Server S6）。
 *
 * 用法（插件入口 main.mjs，插件放在 ServerExPlugin/<id>/ 下）：
 *
 *   import { definePlugin } from '../_sdk/server-plugin.mjs';
 *
 *   definePlugin({
 *     async activate(host) {
 *       host.on('chat.message.stored', (msg) => { ... });
 *       host.onPipeline('inbound', (msg) => ({ action: 'pass' }));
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
      write({ jsonrpc: '2.0', id, method: 'host.call', params: { method, args } });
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
     * @param {'inbound'|'outbound'} stage
     * @param {(message:any)=>({action:string, message?:any}|void)} fn
     */
    onPipeline(stage, fn) {
      if (!pipelineStages.includes(stage)) {
        throw new Error(`管道阶段未在清单 contributes.pipelines 中声明：${stage}`);
      }
      pipelineHandlers.set(stage, fn);
    },

    info: () => callHost('info', []),
    send: (channelId, text) => callHost('send', [channelId, text]),
    capabilities: () => callHost('capabilities', []),

    log: {
      debug: (m) => callHost('log.debug', [m]),
      info: (m) => callHost('log.info', [m]),
      warn: (m) => callHost('log.warn', [m]),
      error: (m) => callHost('log.error', [m]),
    },

    store: {
      getChannel: (id) => callHost('store.getChannel', [id]),
      getUser: (id) => callHost('store.getUser', [id]),
      listChannels: () => callHost('store.listChannels', []),
      listMembers: (channelId) => callHost('store.listMembers', [channelId]),
      listMemberDetails: (channelId) => callHost('store.listMemberDetails', [channelId]),
      listUserChannels: (userId) => callHost('store.listUserChannels', [userId]),
      getFile: (fileId) => callHost('store.getFile', [fileId]),
      addFile: (record) => callHost('store.addFile', [record]),
    },

    config: {
      get: (key) => callHost('config.get', [key]),
      set: (key, value) => callHost('config.set', [key, value]),
    },
  };

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  async function handleRequest(msg) {
    switch (msg.method) {
      case 'hello': {
        const p = msg.params ?? {};
        apiVersion = Number(p.apiVersion) || 0;
        subscriptions = Array.isArray(p.subscriptions) ? p.subscriptions : [];
        pipelineStages = Array.isArray(p.pipelines) ? p.pipelines.map((x) => x.stage) : [];
        return { apiVersion };
      }

      case 'activate': {
        await impl.activate?.(host);
        return { ok: true };
      }

      case 'deactivate': {
        await impl.deactivate?.();
        return { ok: true };
      }

      case 'pipeline': {
        const { stage, message } = msg.params ?? {};
        const fn = pipelineHandlers.get(stage);
        if (!fn) return { action: 'pass' };
        const res = await fn(message);
        return res ?? { action: 'pass' };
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
    if (msg.method === 'event') {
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

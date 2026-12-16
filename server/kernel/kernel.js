/**
 * XPR-Server 内核（S1：扫描 + 校验 + 进程内加载与生命周期）。
 *
 * 生命周期：
 *   Validated → Armed → Starting → Active
 *                         ↘ 抛错/超时 → Failed
 *   Active → Stopping → Stopped
 *
 * 进程内插件与 Hub 共享进程与权限（管理员信任模型，见 docs/server-plugin-kernel.md）。
 * 内核能做的是：把 activate/deactivate 包进 try/catch 与超时，保证一个插件的失败
 * 不影响其它插件与 Hub 本身。
 */

import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { ServerEventBus } from './event-bus.js';
import { ServerPipeline } from './pipeline.js';
import { parseManifestFile } from './manifest.js';

export const PLUGIN_DIR_NAME = 'ServerExPlugin';

/**
 * HostApi 越权错误。
 * v1 的权限强制只覆盖 HostApi 调用——插件直接 require('node:fs') 无法阻止。
 */
export class PermissionError extends Error {
  /**
   * @param {string} permission 需要但未声明的权限
   * @param {string} action 被调用 HostApi 方法名
   */
  constructor(permission, action) {
    super(`权限不足：${action} 需要 ${permission}`);
    this.name = 'PermissionError';
    this.code = 'PERMISSION_DENIED';
    this.permission = permission;
    this.action = action;
  }
}

/** deactivate 的默认超时（毫秒） */
export const DEACTIVATE_TIMEOUT_MS = 3000;

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

/**
 * 把 promise 与超时赛跑。
 * 注意：超时后原 promise 仍在后台运行，无法取消——这是进程内插件的固有局限。
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {string} label
 * @returns {Promise<T>}
 */
function withTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * 从模块命名空间里找生命周期函数。
 * 兼容 ESM 命名导出 与 CJS 的 module.exports（import() 后落在 default 上）。
 * @param {any} mod
 */
function extractLifecycle(mod) {
  if (!mod) return null;
  const candidates = [mod, mod.default];
  for (const c of candidates) {
    if (!c || (typeof c !== 'object' && typeof c !== 'function')) continue;
    if (typeof c.activate === 'function') {
      return {
        activate: c.activate,
        deactivate: typeof c.deactivate === 'function' ? c.deactivate : null,
      };
    }
  }
  return null;
}

export class ServerKernel extends EventEmitter {
  /** @type {Map<string, {manifest: object, state: string, dir: string, warnings: string[], module: any, error: string|null}>} */
  #plugins = new Map();
  /** @type {{dir: string, id: string, reason: string}[]} */
  #rejections = [];
  /** @type {string} */
  #pluginDir;
  /** @type {{debug:Function, info:Function, warn:Function, error:Function}} */
  #logger;
  /** @type {any} Hub 实例（可选；S2 起用于 host.send / host.info） */
  #hub;
  /** @type {any} Store 实例（可选；用于 host.store 受限查询） */
  #store;
  /** @type {ServerEventBus} */
  #bus;
  /** @type {ServerPipeline} */
  #pipeline;

  /**
   * @param {{hubDir: string, hub?: object, store?: object, logger?: object}} options
   *   hubDir = Hub 安装目录（其下是 ServerExPlugin/）
   *   hub / store = Hub 实例与存储实例；不传时 host.info / host.send / host.store 降级为不可用
   */
  constructor({ hubDir, hub = null, store = null, logger = console } = {}) {
    super();
    if (!hubDir || typeof hubDir !== 'string') {
      throw new Error('ServerKernel 需要 hubDir');
    }
    this.#pluginDir = join(hubDir, PLUGIN_DIR_NAME);
    this.#logger = logger || silentLogger;
    this.#hub = hub;
    this.#store = store;
    this.#bus = new ServerEventBus({ logger: this.#logger });
    this.#pipeline = new ServerPipeline({ logger: this.#logger });
  }

  /** 事件总线（供 Hub 发布事件 / 诊断） */
  get bus() {
    return this.#bus;
  }

  /** 管道（供 Hub 调用 / 诊断） */
  get pipeline() {
    return this.#pipeline;
  }

  /** 发布一条事件（由 Hub 调用；异步派发给订阅者） */
  publish(topic, payload) {
    this.#bus.publish(topic, payload);
  }

  /**
   * 执行一段消息管道（由 Hub 调用）。
   * @param {'inbound'|'outbound'} stage
   * @param {any} message
   * @param {number} [budgetMs=50]
   */
  runPipeline(stage, message, budgetMs = 50) {
    return this.#pipeline.run(stage, message, budgetMs);
  }

  /** ServerExPlugin 目录的绝对路径 */
  get pluginDir() {
    return this.#pluginDir;
  }

  /** 合法插件列表（副本） */
  get plugins() {
    return [...this.#plugins.values()];
  }

  /** 被拒绝的插件目录（副本） */
  get rejections() {
    return [...this.#rejections];
  }

  get count() {
    return this.#plugins.size;
  }

  /**
   * 扫描 ServerExPlugin/ 并校验每个插件的清单。
   * 幂等：每次调用清空上一次结果重新扫描（会先停掉已激活的插件）。
   * @returns {Promise<number>} 合法插件数
   */
  async scan() {
    if ([...this.#plugins.values()].some((p) => p.state === 'Active')) {
      await this.stopAll();
    }

    this.#plugins.clear();
    this.#rejections = [];

    if (!existsSync(this.#pluginDir)) {
      this.emit('scanned', { valid: 0, rejected: 0 });
      return 0;
    }

    let entries;
    try {
      entries = readdirSync(this.#pluginDir, { withFileTypes: true });
    } catch (err) {
      this.#rejections.push({
        dir: this.#pluginDir,
        id: '',
        reason: `无法读取插件目录：${err.message}`,
      });
      this.emit('scanned', { valid: 0, rejected: 1 });
      return 0;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;

      const folder = entry.name;
      if (folder.startsWith('.')) continue; // .trusted、.backups 等内部目录
      if (folder.toLowerCase().startsWith('_disabled_')) continue;

      const dir = join(this.#pluginDir, folder);
      const result = parseManifestFile(dir);

      if (!result.valid) {
        this.#rejections.push({
          dir,
          id: result.manifest?.id ?? '',
          reason: result.errors.join('; '),
        });
        continue;
      }

      const id = result.manifest.id;
      if (this.#plugins.has(id)) {
        this.#rejections.push({ dir, id, reason: `插件 id 重复：${id}` });
        continue;
      }

      this.#plugins.set(id, {
        manifest: result.manifest,
        state: 'Validated',
        dir,
        warnings: result.warnings,
        module: null,
        error: null,
      });
    }

    const valid = this.#plugins.size;
    this.emit('scanned', { valid, rejected: this.#rejections.length });
    return valid;
  }

  /** @returns {{manifest:object, state:string, dir:string, warnings:string[]}|null} */
  find(id) {
    return this.#plugins.get(id) ?? null;
  }

  has(id) {
    return this.#plugins.has(id);
  }

  /** 当前状态；不存在返回 null */
  stateOf(id) {
    return this.#plugins.get(id)?.state ?? null;
  }

  // -------------------------------------------------------------------------
  // 生命周期
  // -------------------------------------------------------------------------

  /**
   * 激活一个插件：加载入口模块 → 调用 activate(host)。
   * 失败（加载错误 / 未导出 activate / 抛错 / 超时）只把该插件标为 Failed，不抛出。
   * @param {string} id
   * @returns {Promise<boolean>}
   */
  async activate(id) {
    const entry = this.#plugins.get(id);
    if (!entry) {
      this.#logger.warn(`[xprs] 激活失败：找不到插件 ${id}`);
      return false;
    }
    if (entry.state === 'Active') return true;

    entry.state = 'Armed';
    this.#emitState(entry, null);

    let lifecycle = null;
    try {
      const mod = await this.#loadEntry(entry);
      entry.module = mod;

      lifecycle = extractLifecycle(mod);
      if (!lifecycle) throw new Error('插件未导出 activate(host)');

      entry.state = 'Starting';
      this.#emitState(entry, null);

      const host = this.#createHost(entry);
      const timeoutMs = entry.manifest.runtime.activateTimeoutMs;
      await withTimeout(
        Promise.resolve().then(() => lifecycle.activate(host)),
        timeoutMs,
        `activate(${id})`,
      );

      entry.state = 'Active';
      entry.error = null;
      this.#emitState(entry, null);
      return true;
    } catch (err) {
      entry.state = 'Failed';
      entry.error = err?.message ?? String(err);
      this.#logger.error(`[xprs] 插件 ${id} 激活失败：${entry.error}`);
      this.#emitState(entry, entry.error);
      return false;
    }
  }

  /**
   * 停用一个插件：调用 deactivate()，超时强制标记 Stopped。
   * @param {string} id
   * @returns {Promise<boolean>}
   */
  async deactivate(id) {
    const entry = this.#plugins.get(id);
    if (!entry) return false;
    if (entry.state !== 'Active') {
      if (entry.state === 'Stopped') return true;
      return false;
    }

    entry.state = 'Stopping';
    this.#emitState(entry, null);

    try {
      const lifecycle = extractLifecycle(entry.module);
      if (lifecycle?.deactivate) {
        await withTimeout(Promise.resolve().then(() => lifecycle.deactivate()), DEACTIVATE_TIMEOUT_MS, `deactivate(${id})`);
      }
    } catch (err) {
      this.#logger.warn(`[xprs] 插件 ${id} 停用异常（强制停止）：${err?.message ?? err}`);
    }

    entry.state = 'Stopped';
    entry.module = null;
    // 撤销该插件的全部贡献：事件订阅与管道
    this.#bus.unsubscribePlugin(id);
    this.#pipeline.unregisterPlugin(id);
    this.#emitState(entry, null);
    return true;
  }

  /** 激活所有合法插件；单个失败不影响其它。@returns {Promise<{id:string, ok:boolean}[]>} */
  async activateAll() {
    const results = [];
    for (const [id] of this.#plugins) {
      results.push({ id, ok: await this.activate(id) });
    }
    return results;
  }

  /** 停止所有已激活的插件（逆序）。@returns {Promise<void>} */
  async stopAll() {
    const ids = [...this.#plugins.keys()].reverse();
    for (const id of ids) {
      await this.deactivate(id);
    }
  }

  // -------------------------------------------------------------------------
  // 内部
  // -------------------------------------------------------------------------

  /** 动态加载入口模块；每次用唯一 query 避开 Node 的模块缓存 */
  async #loadEntry(entry) {
    const entryAbs = resolve(entry.dir, entry.manifest.runtime.entry);
    const url = `${pathToFileURL(entryAbs).href}?v=${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return import(url);
  }

  #emitState(entry, detail) {
    this.emit('state', { id: entry.manifest.id, state: entry.state, detail });
  }

  /**
   * S2 的 host：身份、日志、info、send（系统消息）、受限 store 查询、config。
   * 事件与管道在 S3 接入。
   * @param {{manifest: object}} entry
   */
  #createHost(entry) {
    const { id, name, version } = entry.manifest;
    const prefix = `[plugin:${id}]`;
    const log = (level, msg) => {
      const fn = this.#logger[level] || this.#logger.info;
      fn.call(this.#logger, `${prefix} ${msg}`);
    };

    const hub = this.#hub;
    const store = this.#store;
    const haystack = entry.manifest.permissions;

    /** 权限强制：v1 只在 HostApi 调用处强制，不阻止直接 require 原生模块 */
    const requirePerm = (permission, action) => {
      if (haystack.includes(permission)) return;
      this.#logger.warn(`[xprs] ${prefix} 越权尝试：${action} 需要 ${permission}`);
      throw new PermissionError(permission, action);
    };

    const requireStore = (action) => {
      if (store) return store;
      throw new Error(`${action} 不可用：内核未接入 Store`);
    };

    return {
      plugin: { id, name, version },

      log: {
        debug: (m) => log('debug', m),
        info: (m) => log('info', m),
        warn: (m) => log('warn', m),
        error: (m) => log('error', m),
      },

      /** Hub 的公开信息（不涉及权限） */
      info: () => ({
        serverId: hub?.serverId ?? null,
        port: hub?.port ?? 0,
        name: hub?.serverName ?? '',
        onlineCount: hub?.onlineCount ?? 0,
      }),

      /**
       * 订阅事件主题。必须在清单 `subscriptions` 中声明，否则抛错。
       * @returns {()=>void} 取消订阅
       */
      on: (topic, fn) => {
        if (!entry.manifest.subscriptions.includes(topic)) {
          throw new Error(`事件主题未在清单 subscriptions 中声明：${topic}`);
        }
        if (typeof fn !== 'function') throw new TypeError('事件 handler 必须是函数');
        return this.#bus.on(id, topic, fn);
      },

      /** 取消本插件在某主题上的全部订阅 */
      off: (topic) => {
        this.#bus.off(id, topic);
      },

      /**
       * 注册管道处理器。阶段必须在清单 `contributes.pipelines` 中声明，否则抛错。
       * @param {'inbound'|'outbound'} stage
       * @param {(message:any)=>({action:string, message?:any}|void)} fn
       */
      onPipeline: (stage, fn) => {
        const decl = entry.manifest.contributes.pipelines.find((p) => p.stage === stage);
        if (!decl) {
          throw new Error(`管道阶段未在清单 contributes.pipelines 中声明：${stage}`);
        }
        if (typeof fn !== 'function') throw new TypeError('管道 handler 必须是函数');
        this.#pipeline.register(id, stage, decl.priority, fn);
      },

      /**
       * 以系统身份往频道发一条消息。需要 `chat.send` 权限。
       * @returns {{id:string, seq:number}}
       */
      send: (channelId, text) => {
        requirePerm('chat.send', 'host.send');
        if (!hub) throw new Error('host.send 不可用：内核未接入 Hub');
        const res = hub.systemMessage(channelId, text);
        if (!res) throw new Error(`频道不存在：${channelId}`);
        return res;
      },

      /**
       * 受限 Store 访问：只暴露语义化查询，**不暴露 DatabaseSync**。
       * 需要 `storage.read` 权限。
       */
      store: {
        getChannel: (channelId) => {
          requirePerm('storage.read', 'host.store.getChannel');
          return requireStore('host.store.getChannel').getChannel(channelId);
        },
        getUser: (userId) => {
          requirePerm('storage.read', 'host.store.getUser');
          return requireStore('host.store.getUser').getUser(userId);
        },
        listChannels: () => {
          requirePerm('storage.read', 'host.store.listChannels');
          return requireStore('host.store.listChannels').listChannels();
        },
        listMembers: (channelId) => {
          requirePerm('storage.read', 'host.store.listMembers');
          return requireStore('host.store.listMembers').listMembers(channelId);
        },
        listMemberDetails: (channelId) => {
          requirePerm('storage.read', 'host.store.listMemberDetails');
          return requireStore('host.store.listMemberDetails').listMemberDetails(channelId);
        },
        listUserChannels: (userId) => {
          requirePerm('storage.read', 'host.store.listUserChannels');
          return requireStore('host.store.listUserChannels').listUserChannels(userId);
        },
        getFile: (fileId) => {
          requirePerm('storage.read', 'host.store.getFile');
          return requireStore('host.store.getFile').getFile(fileId);
        },
      },

      /**
       * 插件私有配置（持久化在 ServerExPlugin/.config/<id>.json）。
       * 读需要 config.read，写需要 config.write。
       */
      config: {
        get: (key) => {
          requirePerm('config.read', 'host.config.get');
          const cfg = this.#loadConfig(id);
          return Object.prototype.hasOwnProperty.call(cfg, key) ? cfg[key] : undefined;
        },
        set: (key, value) => {
          requirePerm('config.write', 'host.config.set');
          const cfg = this.#loadConfig(id);
          cfg[key] = value;
          this.#saveConfig(id, cfg);
        },
      },
    };
  }

  // -------------------------------------------------------------------------
  // 插件私有配置
  // -------------------------------------------------------------------------

  #configFile(id) {
    return join(this.#pluginDir, '.config', `${id}.json`);
  }

  #loadConfig(id) {
    try {
      const raw = readFileSync(this.#configFile(id), 'utf8');
      const obj = JSON.parse(raw);
      return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
    } catch {
      return {};
    }
  }

  #saveConfig(id, obj) {
    mkdirSync(join(this.#pluginDir, '.config'), { recursive: true });
    writeFileSync(this.#configFile(id), JSON.stringify(obj, null, 2));
  }
}

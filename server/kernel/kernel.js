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
import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { parseManifestFile } from './manifest.js';

export const PLUGIN_DIR_NAME = 'ServerExPlugin';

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

  /**
   * @param {{hubDir: string, logger?: object}} options hubDir = Hub 安装目录（其下是 ServerExPlugin/）
   */
  constructor({ hubDir, logger = console } = {}) {
    super();
    if (!hubDir || typeof hubDir !== 'string') {
      throw new Error('ServerKernel 需要 hubDir');
    }
    this.#pluginDir = join(hubDir, PLUGIN_DIR_NAME);
    this.#logger = logger || silentLogger;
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
   * S1 的最小 host：只有身份与日志。S2 会补齐 send/store/事件/管道。
   * @param {{manifest: object}} entry
   */
  #createHost(entry) {
    const { id, name, version } = entry.manifest;
    const prefix = `[plugin:${id}]`;
    const log = (level, msg) => {
      const fn = this.#logger[level] || this.#logger.info;
      fn.call(this.#logger, `${prefix} ${msg}`);
    };

    return {
      plugin: { id, name, version },
      log: {
        debug: (m) => log('debug', m),
        info: (m) => log('info', m),
        warn: (m) => log('warn', m),
        error: (m) => log('error', m),
      },
      info: () => ({ serverId: null, port: 0, name: '', onlineCount: 0 }),
    };
  }
}

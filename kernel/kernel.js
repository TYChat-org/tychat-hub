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
import { randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { MSG } from '../constants.js';

import { ServerEventBus } from './event-bus.js';
import { ServerPipeline } from './pipeline.js';
import { AuditFile, filterAudit } from './audit-log.js';
import { CapabilityRegistry } from './registry.js';
import { TrustStore } from './trust.js';
import { parseManifestFile, SERVER_API_VERSION } from './manifest.js';
import { ProcessHost } from './process-host.js';

export const PLUGIN_DIR_NAME = 'ServerExPlugin';

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** 校验并规范化 host.sendTo / host.broadcast 的信封（服务端插件 → 客户端的出站帧） */
function normalizeOutboundEnvelope(env, defaults) {
  if (!isPlainObject(env)) throw new Error('env 必须是对象');
  const type = typeof env.type === 'string' && env.type ? env.type : MSG.CHAT_RECV;
  if (!Object.values(MSG).includes(type)) throw new Error(`不支持的 env.type：${type}`);
  const out = {
    id: typeof env.id === 'string' && env.id ? env.id : `s_${randomUUID()}`,
    type,
    ts: Number.isSafeInteger(env.ts) && env.ts > 0 ? env.ts : Date.now(),
    seq: Number.isSafeInteger(env.seq) && env.seq >= 0 ? env.seq : 0,
    from: typeof env.from === 'string' ? env.from : defaults.from,
    to: typeof env.to === 'string' ? env.to : defaults.to,
    body: isPlainObject(env.body) ? env.body : {},
  };
  if (typeof env.reply_to === 'string' && env.reply_to) out.reply_to = env.reply_to;
  if (typeof env.via === 'string' && env.via) out.via = env.via;
  return out;
}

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
  /** @type {CapabilityRegistry} */
  #registry;
  /** @type {TrustStore} */
  #trust;
  /** @type {'enforce'|'warn'|'off'} */
  #trustPolicy;
  /** @type {string|null} 数据目录（插件数据根，由 main() 传入） */
  #dataDir = null;
  /** 越权审计（环形，最多 AUDIT_MAX 条） @type {{ts:number, pluginId:string, action:string, permission:string}[]} */
  #audit = [];
  /** @type {AuditFile|null} 审计落盘（dataDir 可用时）；内存环始终保留最近 AUDIT_MAX 条 */
  #auditFile = null;

  // ---- 宿主 HTTP 服务（host.http；首次 route/ready 时懒启动，仅 127.0.0.1 随机端口）----
  #httpServer = null;
  #httpPort = 0;
  #httpReady = null;
  #httpToken = randomBytes(24).toString('hex');
  #httpRoutes = new Map();

  static AUDIT_MAX = 200;

  /**
   * @param {{hubDir: string, hub?: object, store?: object, logger?: object}} options
   *   hubDir = Hub 安装目录（其下是 ServerExPlugin/）
   *   hub / store = Hub 实例与存储实例；不传时 host.info / host.send / host.store 降级为不可用
   */
  constructor({
    hubDir,
    hub = null,
    store = null,
    dataDir = null,
    logger = console,
    trustPolicy = 'enforce',
  } = {}) {
    super();
    if (!hubDir || typeof hubDir !== 'string') {
      throw new Error('ServerKernel 需要 hubDir');
    }
    this.#pluginDir = join(hubDir, PLUGIN_DIR_NAME);
    this.#logger = logger || silentLogger;
    this.#hub = hub;
    this.#store = store;
    this.#dataDir = dataDir ?? null;
    this.#auditFile = this.#dataDir ? new AuditFile(join(this.#dataDir, 'audit')) : null;
    this.#bus = new ServerEventBus({
      logger: this.#logger,
      onError: (e) => this.#reportPluginError(e.pluginId, e.topic, e.message),
    });
    this.#pipeline = new ServerPipeline({
      logger: this.#logger,
      onError: (e) => this.#reportPluginError(e.pluginId, `pipeline:${e.stage}`, e.message),
    });
    this.#registry = new CapabilityRegistry();
    this.#trust = new TrustStore(this.#pluginDir);
    this.#trustPolicy = ['enforce', 'warn', 'off'].includes(trustPolicy)
      ? trustPolicy
      : 'enforce';
  }

  /** 能力注册表 */
  get registry() {
    return this.#registry;
  }

  /** 取某能力的实现对象（Hub 用）；没有返回 null */
  capability(name) {
    return this.#registry.get(name);
  }

  /** 越权审计记录（副本） */
  auditLog() {
    return [...this.#audit];
  }

  /** 审计是否落盘（dataDir 可用时为 true） */
  get auditPersisted() {
    return !!this.#auditFile;
  }

  /**
   * 查询审计记录：有 dataDir 时读落盘 JSONL（含轮转历史，最老→最新），否则读内存环。
   * @param {{limit?:number, pluginId?:string, action?:string, permission?:string, sinceTs?:number}} [filter]
   * @returns {{ts:number, pluginId:string, action:string, permission:string}[]} 按时间升序，最多 limit 条（默认 200，上限 2000）
   */
  auditQuery(filter = {}) {
    const limit = Math.min(Math.max(Number(filter.limit) || 200, 1), 2000);
    let list;
    if (this.#auditFile) {
      try {
        list = this.#auditFile.readAll();
      } catch (err) {
        this.#logger.warn(`[xprs] 读取审计落盘失败（改用内存环）：${err?.message ?? err}`);
        list = [...this.#audit];
      }
    } else {
      list = [...this.#audit];
    }
    list = filterAudit(list, filter);
    if (list.length > limit) list = list.slice(-limit);
    return list;
  }

  /** 记录一条审计：内存环 + 落盘（失败只警告）+ 通知 audit 事件 */
  #recordAudit(rec) {
    this.#audit.push(rec);
    if (this.#audit.length > ServerKernel.AUDIT_MAX) this.#audit.shift();
    if (this.#auditFile) {
      try {
        this.#auditFile.append(rec);
      } catch (err) {
        this.#logger.warn(`[xprs] 审计落盘失败：${err?.message ?? err}`);
      }
    }
    this.emit('audit', rec);
  }

  /** 当前信任策略 */
  get trustPolicy() {
    return this.#trustPolicy;
  }

  /**
   * 插件信任状态：当前清单哈希 vs 管理员上次确认的哈希。
   * @returns {{storedHash:string|null, currentHash:string|null, trusted:boolean, changed:boolean}|null}
   */
  trustInfo(id) {
    const entry = this.#plugins.get(id);
    if (!entry) return null;

    const rec = this.#trust.record(id);
    const storedHash = rec?.hash ?? null;
    const currentHash = entry.manifest.hash ?? null;
    return {
      storedHash,
      currentHash,
      trusted: Boolean(storedHash) && storedHash === currentHash,
      changed: Boolean(storedHash) && storedHash !== currentHash,
    };
  }

  /** 管理员确认：记下当前清单哈希 */
  trust(id) {
    const entry = this.#plugins.get(id);
    if (!entry || !entry.manifest.hash) return false;
    this.#trust.confirm(id, entry.manifest.hash);
    this.#logger.info(`[xprs] 已信任插件 ${id}（${entry.manifest.hash.slice(0, 12)}）`);
    return true;
  }

  /** 撤销信任 */
  revokeTrust(id) {
    this.#trust.revoke(id);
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
   * @param {'Inbound'|'Outbound'} stage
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
   * 安全约束：有插件正在运行时拒绝重扫（会清空注册表），需先 stopAll()，
   * 或显式 `scan({ force: true })` 让内核先停掉全部插件再扫。
   * @param {{force?: boolean}} [options]
   * @returns {Promise<number>} 合法插件数
   */
  async scan({ force = false } = {}) {
    const busy = [...this.#plugins.values()].filter(
      (p) => p.state === 'Active' || p.state === 'Starting' || p.state === 'Stopping',
    );
    if (busy.length > 0) {
      if (!force) {
        throw new Error(
          `有 ${busy.length} 个插件正在运行，先 stopAll() 再 scan()，或使用 scan({ force: true })`,
        );
      }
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
      if (folder.startsWith('_')) continue; // _sdk、_disabled_* 等内部目录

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
        proc: null,
        error: null,
        generation: 0,
        lock: null,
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

  /** 进程外插件的 ProcessHost（未启用/不存在返回 null，诊断用） */
  procOf(id) {
    return this.#plugins.get(id)?.proc ?? null;
  }

  /** 是否处于资源超限熔断状态（activate 会被拒绝，直到 resetCircuit 解除） */
  isCircuitBroken(id) {
    return !!this.#plugins.get(id)?.circuitBroken;
  }

  /** 解除熔断并清空超限计数；返回插件是否存在 */
  resetCircuit(id) {
    const entry = this.#plugins.get(id);
    if (!entry) return false;
    entry.circuitBroken = false;
    entry.circuitError = null;
    entry.limitTrips = [];
    return true;
  }

  // -------------------------------------------------------------------------
  // 生命周期
  // -------------------------------------------------------------------------

  /**
   * 激活一个插件：加载入口模块 → 调用 activate(host)。
   * 同一插件的生命周期操作串行执行（并发 activate/deactivate 不会重入）。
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
    if (entry.circuitBroken) {
      entry.state = 'Failed';
      entry.error = entry.circuitError || '熔断：近期资源超限，已暂停激活（resetCircuit 后解除）';
      this.#emitState(entry, entry.error);
      this.#logger.warn(`[xprs] 插件 ${id} 处于资源熔断状态，拒绝激活`);
      return false;
    }
    return this.#withLock(entry, () => this.#activateLocked(entry));
  }

  /** 同一 entry 的生命周期操作串行队列（避免并发 activate/deactivate 重入） */
  async #withLock(entry, fn) {
    const prev = entry.lock;
    let release;
    const mine = new Promise((resolve) => {
      release = resolve;
    });
    entry.lock = mine;
    if (prev) {
      try {
        await prev;
      } catch {
        /* ignore */
      }
    }
    try {
      return await fn();
    } finally {
      if (entry.lock === mine) entry.lock = null;
      release();
    }
  }

  /**
   * 激活失败/异常的上报：写日志 + kernel 事件 + 发布 PluginError 事件。
   * @param {string|null} pluginId
   * @param {string} source
   * @param {string} message
   */
  #reportPluginError(pluginId, source, message) {
    const info = { pluginId: pluginId ?? '', source, message: String(message ?? '') };
    this.#logger?.error?.(`[xprs] 插件 ${info.pluginId} 错误（${source}）：${info.message}`);
    this.emit('pluginError', info);
    // 防止 PluginError 的订阅者异常再次递归发布
    if (source !== 'PluginError') {
      this.#bus.publish('PluginError', info);
    }
  }

  /**
   * @param {any} entry
   */
  async #activateLocked(entry) {
    const id = entry.manifest.id;
    if (entry.state === 'Active') return true;
    if (entry.state === 'Starting' || entry.state === 'Stopping') return false;

    // ---- 信任检查（S4）----
    if (this.#trustPolicy !== 'off') {
      const ti = this.trustInfo(id);
      if (!ti.trusted) {
        const msg = ti.changed
          ? `插件清单已变化，需管理员重新确认信任：${id}`
          : `插件未被信任（首次启用需管理员确认）：${id}`;
        if (this.#trustPolicy === 'enforce') {
          entry.state = 'Armed';
          entry.error = msg;
          this.#logger.warn(`[xprs] ${msg}`);
          this.#emitState(entry, msg);
          return false;
        }
        this.#logger.warn(`[xprs] ${msg}（trustPolicy=warn，继续激活）`);
      }
    }

    // ---- 依赖检查（S4）----
    for (const dep of entry.manifest.requires.plugins) {
      const d = this.#plugins.get(dep);
      if (!d || d.state !== 'Active') {
        entry.state = 'Armed';
        entry.error = `缺少依赖：${dep}`;
        this.#logger.warn(`[xprs] 插件 ${id} 缺少依赖 ${dep}`);
        this.#emitState(entry, entry.error);
        return false;
      }
    }

    // 新的激活代际：上一次激活的 host 对象立即失效（迟到的 provide/on 等会被拒绝）
    entry.generation += 1;
    entry.state = 'Armed';
    this.#emitState(entry, null);

    if (entry.manifest.runtime.type === 'process') {
      return this.#activateProcess(entry);
    }

    let lifecycle = null;
    try {
      // 模块缓存：同一 entry 再次激活复用已加载模块，不重复执行顶层副作用
      let mod = entry.module;
      if (!mod) {
        mod = await this.#loadEntry(entry);
        entry.module = mod;
      }

      lifecycle = extractLifecycle(mod);
      if (!lifecycle) throw new Error('插件未导出 activate(host)');

      entry.state = 'Starting';
      this.#emitState(entry, null);

      // 先登记能力再 activate：插件在 activate 里调 host.capabilities() 要能看到自己
      this.#registry.register(id, entry.manifest.contributes.capabilities);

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
      this.#scheduleClear(entry);
      this.#registry.unregisterPlugin(id);
      entry.state = 'Failed';
      entry.error = err?.message ?? String(err);
      this.#logger.error(`[xprs] 插件 ${id} 激活失败：${entry.error}`);
      this.#emitState(entry, entry.error);
      return false;
    }
  }

  /**
   * 停用一个插件：先级联停用依赖它的插件，再调用 deactivate()，超时强制标记 Stopped。
   * @param {string} id
   * @returns {Promise<boolean>}
   */
  async deactivate(id) {
    const entry = this.#plugins.get(id);
    if (!entry) return false;
    return this.#withLock(entry, async () => {
      if (entry.state === 'Active') {
        await this.#cascadeDeactivate(id);
      }
      return this.#deactivateLocked(entry);
    });
  }

  /** 先停用所有（传递）依赖 id 的 Active 插件（先停最深的依赖者） */
  async #cascadeDeactivate(id) {
    for (const [pid, p] of [...this.#plugins.entries()]) {
      if (p.state !== 'Active') continue;
      if (!p.manifest.requires.plugins.includes(id)) continue;
      await this.#withLock(p, async () => {
        if (p.state !== 'Active') return true;
        await this.#cascadeDeactivate(pid);
        return this.#deactivateLocked(p);
      });
    }
  }

  async #deactivateLocked(entry) {
    const id = entry.manifest.id;
    if (entry.state !== 'Active') {
      if (entry.state === 'Stopped') return true;
      return false;
    }

    entry.state = 'Stopping';
    this.#scheduleClear(entry);
    this.#emitState(entry, null);

    if (entry.proc) {
      // 进程插件：deactivate 请求 → 关 stdin → 等退出，超时 kill
      try {
        await entry.proc.request('Deactivate', {}, DEACTIVATE_TIMEOUT_MS);
      } catch (err) {
        this.#logger.warn(
          `[xprs] 进程插件 ${id} deactivate 失败（强制退出）：${err?.message ?? err}`,
        );
      }
      const proc = entry.proc;
      entry.proc = null;
      await proc.shutdown(1500);
    } else {
      try {
        const lifecycle = extractLifecycle(entry.module);
        if (lifecycle?.deactivate) {
          await withTimeout(
            Promise.resolve().then(() => lifecycle.deactivate()),
            DEACTIVATE_TIMEOUT_MS,
            `deactivate(${id})`,
          );
        }
      } catch (err) {
        this.#logger.warn(`[xprs] 插件 ${id} 停用异常（强制停止）：${err?.message ?? err}`);
      }
    }

    entry.state = 'Stopped';
    // 让本次激活的 host 全部失效（迟到的回调不能再改内核）
    entry.generation += 1;
    // 撤销该插件的全部贡献：事件订阅、管道与能力
    this.#bus.unsubscribePlugin(id);
    this.#pipeline.unregisterPlugin(id);
    this.#registry.unregisterPlugin(id);
    this.#emitState(entry, null);
    return true;
  }

  // -------------------------------------------------------------------------
  // 进程外插件（S6）
  // -------------------------------------------------------------------------

  /** 每个插件最多同时注册的定时任务数（host.schedule） */
  static MAX_SCHEDULES = 32;
  static MIN_SCHEDULE_INTERVAL_MS = 1000;
  static MAX_SCHEDULE_INTERVAL_MS = 86400000;

  /** 允许进程插件远程调用的 HostApi 方法白名单 */
  static PROCESS_HOST_METHODS = new Set([
    'LogDebug',
    'LogInfo',
    'LogWarn',
    'LogError',
    'Info',
    'Send',
    'Capabilities',
    'StoreGetChannel',
    'StoreGetUser',
    'StoreListChannels',
    'StoreListMembers',
    'StoreListMemberDetails',
    'StoreListUserChannels',
    'StoreGetFile',
    'StoreAddFile',
    'StoreRemoveFile',
    'ConfigGet',
    'ConfigSet',
    'ConfigTemplate',
    'SendTo',
    'Broadcast',
    'StoreAppendMessage',
    'StoreEnsureTable',
    'HttpPort',
    'HttpToken',
    'Schedule',
    'Unschedule',
  ]);

  /**
   * 激活进程外插件：spawn → hello 握手 → 订阅事件/管道 → activate 请求。
   * 任何一步失败都清理子进程并标 Failed。
   */
  async #activateProcess(entry) {
    const id = entry.manifest.id;
    const manifest = entry.manifest;

    const entryAbs = resolve(entry.dir, manifest.runtime.entry);
    const proc = new ProcessHost({
      pluginId: id,
      entryFile: entryAbs,
      args: manifest.runtime.args ?? [],
      logger: this.#logger,
      limits: manifest.runtime.limits,
    });
    entry.proc = proc;

    // 在 spawn 之前挂好回调：插件一启动就可能调用 HostCall
    const host = this.#createHost(entry);
    proc.onHostCall((method, args) => this.#dispatchHostCall(entry, host, method, args));
    proc.onExit((info) => this.#handleProcessExit(entry, info));

    try {
      entry.state = 'Starting';
      this.#emitState(entry, null);

      // 进程插件不能 provide 可调用实现对象：contributes.capabilities 只做声明，不登记
      proc.start();

      const timeoutMs = manifest.runtime.activateTimeoutMs;

      // 1) hello：核对 apiVersion
      const hello = await proc.request(
        'Hello',
        {
          apiVersion: SERVER_API_VERSION,
          pluginId: id,
          name: manifest.name,
          version: manifest.version,
          subscriptions: manifest.subscriptions,
          pipelines: manifest.contributes.pipelines,
        },
        timeoutMs,
      );
      if (!hello || hello.apiVersion !== SERVER_API_VERSION) {
        throw new Error(
          `插件 hello 未返回兼容的 apiVersion（内核支持 ${SERVER_API_VERSION}，收到 ${JSON.stringify(hello)}）`,
        );
      }

      // 2) 按清单 subscriptions 自动订阅事件，转发为 event 通知
      for (const topic of manifest.subscriptions) {
        this.#bus.on(id, topic, (payload) => {
          proc.notify('Event', { topic, payload });
        });
      }

      // 3) 管道：内核按需向进程插件发 RPC
      for (const p of manifest.contributes.pipelines) {
        this.#pipeline.register(id, p.stage, p.priority, (message) =>
          proc.request('Pipeline', { stage: p.stage, message }, 2000),
        );
      }

      // 4) activate 生命周期
      await proc.request('Activate', {}, timeoutMs);

      entry.state = 'Active';
      entry.error = null;
      this.#emitState(entry, null);
      return true;
    } catch (err) {
      const priorError = entry.error;
      this.#scheduleClear(entry);
      await this.#cleanupProcess(entry);
      entry.state = 'Failed';
      // 资源超限终止（#handleProcessExit 已记录具体原因）不被「插件进程已退出」的泛化错误覆盖
      const keepPrior = priorError
        && (priorError.includes('资源限制') || priorError.includes('熔断'));
      entry.error = keepPrior ? priorError : (err?.message ?? String(err));
      this.#logger.error(`[xprs] 进程插件 ${id} 激活失败：${entry.error}`);
      this.#emitState(entry, entry.error);
      return false;
    }
  }

  /** 清理进程插件：停子进程 + 撤销订阅/管道/能力 */
  async #cleanupProcess(entry) {
    const id = entry.manifest.id;
    if (entry.proc) {
      const proc = entry.proc;
      entry.proc = null;
      await proc.shutdown(800);
    }
    this.#bus.unsubscribePlugin(id);
    this.#pipeline.unregisterPlugin(id);
    this.#registry.unregisterPlugin(id);
  }

  /** 进程意外退出：撤销贡献并标 Failed（主动 stop 期间 state=Stopping，不标） */
  #handleProcessExit(entry, info) {
    const id = entry.manifest.id;
    if (entry.proc) entry.proc = null;
    if (info?.limitTripped) {
      const limits = entry.manifest.runtime.limits || {};
      const now = Date.now();
      const win = limits.tripWindowMs || 5 * 60 * 1000;
      const maxTrips = limits.maxTrips || 3;
      entry.limitTrips = (entry.limitTrips || []).concat(now).filter((t) => now - t <= win);
      if (entry.limitTrips.length >= maxTrips) {
        entry.circuitBroken = true;
        entry.circuitError = `熔断：${win}ms 内资源超限 ${entry.limitTrips.length} 次，已暂停激活（需要 resetCircuit 恢复）`;
        this.#logger.error(`[xprs] 插件 ${id} ${entry.circuitError}`);
      }
    }
    this.#bus.unsubscribePlugin(id);
    this.#pipeline.unregisterPlugin(id);
    this.#registry.unregisterPlugin(id);

    if (entry.state === 'Active' || entry.state === 'Starting') {
      entry.state = 'Failed';
      entry.error = info?.error
        ? `插件进程异常：${info.error}`
        : `插件进程退出（code=${info.code}, signal=${info.signal}）`;
      this.#logger.error(`[xprs] 进程插件 ${id} 意外退出：${entry.error}`);
      this.#emitState(entry, entry.error);
      this.#reportPluginError(id, 'process.exit', entry.error);
    }
  }

  /** 分发进程插件的 HostCall 请求：只允许白名单方法 */
  /**
   * 进程插件 HostApi 线名（大驼峰）→ 内核 host 对象上的 JS API 路径。
   * 例：StoreGetChannel → host.store.getChannel，LogInfo → HostLog.info。
   */
  static PROCESS_HOST_DISPATCH = Object.freeze({
    LogDebug: ['log', 'debug'],
    LogInfo: ['log', 'info'],
    LogWarn: ['log', 'warn'],
    LogError: ['log', 'error'],
    Info: ['info'],
    Send: ['send'],
    Capabilities: ['capabilities'],
    StoreGetChannel: ['store', 'getChannel'],
    StoreGetUser: ['store', 'getUser'],
    StoreListChannels: ['store', 'listChannels'],
    StoreListMembers: ['store', 'listMembers'],
    StoreListMemberDetails: ['store', 'listMemberDetails'],
    StoreListUserChannels: ['store', 'listUserChannels'],
    StoreGetFile: ['store', 'getFile'],
    StoreAddFile: ['store', 'addFile'],
    StoreRemoveFile: ['store', 'removeFile'],
    ConfigGet: ['config', 'get'],
    ConfigSet: ['config', 'set'],
    ConfigTemplate: ['config', 'template'],
    SendTo: ['sendTo'],
    Broadcast: ['broadcast'],
    StoreAppendMessage: ['store', 'appendMessage'],
    StoreEnsureTable: ['store', 'ensureTable'],
    HttpPort: ['http', 'port'],
    HttpToken: ['http', 'token'],
  });

  #dispatchHostCall(entry, host, method, args) {
    if (method === 'Schedule') {
      return this.#scheduleRegister(entry, {
        name: Array.isArray(args) ? args[0] : undefined,
        intervalMs: Array.isArray(args) ? args[1] : undefined,
        once: Array.isArray(args) && !!args[2],
        id: Array.isArray(args) ? args[3] : undefined,
        payload: Array.isArray(args) ? args[4] : undefined,
      });
    }
    if (method === 'Unschedule') {
      this.#scheduleCancel(entry, Array.isArray(args) ? args[0] : undefined);
      return { ok: true };
    }
    if (!ServerKernel.PROCESS_HOST_METHODS.has(method)) {
      throw new Error(`不允许的 HostApi 方法：${String(method)}`);
    }
    const path = ServerKernel.PROCESS_HOST_DISPATCH[method];
    if (!path) throw new Error(`HostApi 方法不存在：${method}`);
    // http.port / http.token 是属性（getter），不是函数：直接返回值
    if (path[0] === 'http' && (path[1] === 'port' || path[1] === 'token')) {
      return host.http[path[1]];
    }
    let target = host;
    for (let i = 0; i < path.length - 1; i++) target = target?.[path[i]];
    const fn = target?.[path[path.length - 1]];
    if (typeof fn !== 'function') throw new Error(`HostApi 方法不存在：${method}`);
    return fn.apply(target, Array.isArray(args) ? args : []);
  }

  /**
   * 激活所有合法插件：按 requires.plugins 拓扑排序；缺失依赖 → Failed；循环依赖 → Failed。
   * 单个失败不影响其它。@returns {Promise<{id:string, ok:boolean}[]>}
   */
  async activateAll() {
    const results = [];

    const cycleIds = this.#findCycles();
    for (const id of cycleIds) {
      const e = this.#plugins.get(id);
      if (!e) continue;
      e.state = 'Failed';
      e.error = '循环依赖';
      this.#logger.error(`[xprs] 插件 ${id} 激活失败：循环依赖`);
      this.#emitState(e, e.error);
      results.push({ id, ok: false });
    }

    const pending = [...this.#plugins.keys()].filter(
      (id) => !cycleIds.has(id) && this.#plugins.get(id).state !== 'Active',
    );

    let changed = true;
    while (changed) {
      changed = false;
      for (const id of [...pending]) {
        const e = this.#plugins.get(id);
        if (!e || e.state === 'Failed') {
          pending.splice(pending.indexOf(id), 1);
          continue;
        }

        const missing = e.manifest.requires.plugins.find((d) => !this.#plugins.has(d));
        if (missing) {
          e.state = 'Failed';
          e.error = `缺少依赖：${missing}`;
          this.#emitState(e, e.error);
          pending.splice(pending.indexOf(id), 1);
          results.push({ id, ok: false });
          changed = true;
          continue;
        }

        const ready = e.manifest.requires.plugins.every(
          (d) => this.#plugins.get(d).state === 'Active',
        );
        if (!ready) continue;

        const ok = await this.activate(id);
        results.push({ id, ok });
        pending.splice(pending.indexOf(id), 1);
        changed = true;
      }
    }

    for (const id of pending) {
      const e = this.#plugins.get(id);
      if (!e || e.state === 'Active' || e.state === 'Failed') continue;
      e.state = 'Failed';
      e.error = e.error || '依赖未满足';
      this.#emitState(e, e.error);
      results.push({ id, ok: false });
    }

    return results;
  }

  /** 找出 requires.plugins 成环的插件集合 */
  #findCycles() {
    const ids = new Set(this.#plugins.keys());
    const state = new Map();
    const stack = [];
    const cycles = new Set();

    const visit = (id) => {
      state.set(id, 1);
      stack.push(id);
      const e = this.#plugins.get(id);
      for (const dep of e?.manifest.requires.plugins ?? []) {
        if (!ids.has(dep)) continue;
        const st = state.get(dep) ?? 0;
        if (st === 1) {
          const idx = stack.indexOf(dep);
          for (let i = idx; i < stack.length; i++) cycles.add(stack[i]);
        } else if (st === 0) {
          visit(dep);
        }
      }
      stack.pop();
      state.set(id, 2);
    };

    for (const id of ids) {
      if ((state.get(id) ?? 0) === 0) visit(id);
    }
    return cycles;
  }

  /** 停止所有已激活的插件（拓扑逆序：先停依赖者，再停被依赖者）。@returns {Promise<void>} */
  async stopAll() {
    const order = this.#topoOrder();
    for (const id of [...order].reverse()) {
      const e = this.#plugins.get(id);
      if (!e) continue;
      if (e.state === 'Active' || e.state === 'Starting' || e.state === 'Stopping') {
        await this.deactivate(id);
      }
    }
  }

  /** 按 requires.plugins 拓扑排序（被依赖者在先）；有环时跳过回边 */
  #topoOrder() {
    const ids = new Set(this.#plugins.keys());
    const visited = new Set();
    const order = [];
    const visit = (id, stack) => {
      if (visited.has(id) || stack.has(id)) return;
      stack.add(id);
      const e = this.#plugins.get(id);
      for (const dep of e?.manifest.requires.plugins ?? []) {
        if (ids.has(dep)) visit(dep, stack);
      }
      stack.delete(id);
      visited.add(id);
      order.push(id);
    };
    for (const id of ids) visit(id, new Set());
    return order;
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
  // ---- 定时任务（P2 §4.3 host.schedule）----
  // 内核持 timer：进程内插件直接回调 handler；进程外插件到点发 ScheduleTick RPC（由 SDK 调 handler）。
  // 插件停用/激活失败时 #scheduleClear 清理全部任务。

  #scheduleRegister(entry, spec) {
    const id = entry.manifest.id;
    const name = typeof spec.name === 'string' ? spec.name.trim() : '';
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(name)) {
      throw new Error('host.schedule: name 必须是 1–64 个 [A-Za-z0-9._-]');
    }
    const intervalMs = Number(spec.intervalMs);
    if (!Number.isFinite(intervalMs) || !Number.isInteger(intervalMs)
        || intervalMs < ServerKernel.MIN_SCHEDULE_INTERVAL_MS
        || intervalMs > ServerKernel.MAX_SCHEDULE_INTERVAL_MS) {
      throw new Error(`host.schedule: intervalMs 必须是 ${ServerKernel.MIN_SCHEDULE_INTERVAL_MS}..${ServerKernel.MAX_SCHEDULE_INTERVAL_MS} 的整数`);
    }
    const once = !!spec.once;
    let sid = spec.id === undefined || spec.id === null ? '' : String(spec.id);
    if (sid) {
      if (!/^[A-Za-z0-9._:-]{1,80}$/.test(sid)) {
        throw new Error('host.schedule: id 必须是 1–80 个 [A-Za-z0-9._:-]');
      }
    } else {
      sid = `s${(entry.scheduleSeq = (entry.scheduleSeq || 0) + 1)}`;
    }
    if (!entry.schedules) entry.schedules = new Map();
    const map = entry.schedules;
    const existing = map.get(sid);
    if (existing) {
      clearTimeout(existing.timer);
      clearInterval(existing.timer);
      map.delete(sid);
    }
    if (map.size >= ServerKernel.MAX_SCHEDULES) {
      throw new Error(`host.schedule: 每个插件最多 ${ServerKernel.MAX_SCHEDULES} 个定时任务`);
    }
    const rec = {
      id: sid,
      name,
      intervalMs,
      once,
      payload: spec.payload,
      handler: typeof spec.handler === 'function' ? spec.handler : null,
      count: 0,
      timer: null,
    };
    const fire = async () => {
      if (entry.state !== 'Active') {
        this.#scheduleCancel(entry, sid);
        return;
      }
      rec.count += 1;
      try {
        if (rec.handler) {
          await rec.handler(rec.payload, { id: sid, name, count: rec.count });
        } else if (entry.proc) {
          await entry.proc.request('ScheduleTick', {
            id: sid,
            name,
            payload: rec.payload,
            count: rec.count,
          }, 5000);
        }
      } catch (err) {
        this.#logger.warn(`[xprs] 定时任务 ${id}/${name}#${sid} 触发失败：${err?.message ?? err}`);
      }
      if (rec.once) {
        const cur = entry.schedules && entry.schedules.get(sid);
        if (cur === rec) {
          clearTimeout(cur.timer);
          clearInterval(cur.timer);
          entry.schedules.delete(sid);
        }
      }
    };
    rec.timer = once ? setTimeout(fire, intervalMs) : setInterval(fire, intervalMs);
    if (rec.timer && typeof rec.timer.unref === 'function') rec.timer.unref();
    map.set(sid, rec);
    this.#logger.debug(`[xprs] ${id} 注册定时任务 ${name}#${sid}（${intervalMs}ms${once ? '，一次性' : ''}）`);
    return { id: sid };
  }

  #scheduleCancel(entry, sid) {
    if (!entry.schedules) return { ok: true };
    const key = sid === undefined || sid === null ? '' : String(sid);
    const rec = entry.schedules.get(key);
    if (rec) {
      clearTimeout(rec.timer);
      clearInterval(rec.timer);
      entry.schedules.delete(key);
    }
    return { ok: true };
  }

  #scheduleClear(entry) {
    if (!entry.schedules) return;
    for (const rec of entry.schedules.values()) {
      clearTimeout(rec.timer);
      clearInterval(rec.timer);
    }
    entry.schedules.clear();
  }

  /**
   * @param {{manifest: object}} entry
   */
  #createHost(entry) {
    const self = this;
    const { id, name, version } = entry.manifest;
    const prefix = `[plugin:${id}]`;
    const log = (level, msg) => {
      const fn = this.#logger[level] || this.#logger.info;
      fn.call(this.#logger, `${prefix} ${msg}`);
    };

    const hub = this.#hub;
    const store = this.#store;
    const configFields = Array.isArray(entry.manifest.configFields) ? entry.manifest.configFields : [];
    const haystack = entry.manifest.permissions;

    /** 权限强制：v1 只在 HostApi 调用处强制，不阻止直接 require 原生模块 */
    const requirePerm = (permission, action) => {
      if (haystack.includes(permission)) return;

      const rec = { ts: Date.now(), pluginId: id, action, permission };
      this.#recordAudit(rec);

      this.#logger.warn(`[xprs] ${prefix} 越权尝试：${action} 需要 ${permission}`);
      throw new PermissionError(permission, action);
    };

    const requireStore = (action) => {
      if (store) return store;
      throw new Error(`${action} 不可用：内核未接入 Store`);
    };

    // 激活上下文守卫：activate 超时/失败/停用或已开始新一代激活后，旧 host
    // 的副作用调用（provide/on/onPipeline/send/store 写/config 写）一律拒绝，
    // 保证「停用/失败后贡献全部回滚」不被迟到回调破坏。
    const gen = entry.generation;
    const assertAlive = (action) => {
      if (entry.generation !== gen || (entry.state !== 'Starting' && entry.state !== 'Active')) {
        const err = new Error(`插件 ${id} 的激活上下文已失效（${action}）`);
        err.code = 'CONTEXT_STALE';
        throw err;
      }
    };

    return {
      plugin: { id, name, version },

      log: {
        debug: (m) => log('debug', m),
        info: (m) => log('Info', m),
        warn: (m) => log('warn', m),
        error: (m) => log('error', m),
      },

      /** Hub 的公开信息（不涉及权限） */
      info: () => ({
        serverId: hub?.serverId ?? null,
        port: hub?.port ?? 0,
        name: hub?.serverName ?? '',
        onlineCount: hub?.onlineCount ?? 0,
        dataDir: this.#dataDir,
      }),

      /** 当前已注册的能力及其提供者 */
      capabilities: () => this.#registry.list(),

      /**
       * 登记某能力的实现对象。能力名必须在清单 contributes.capabilities 中声明。
       * Hub 通过 kernel.capability(name) 取到它。
       */
      provide: (name, impl) => {
        assertAlive('host.provide');
        if (!entry.manifest.contributes.capabilities.includes(name)) {
          throw new Error(`能力未在清单 contributes.capabilities 中声明：${name}`);
        }
        if (!impl || (typeof impl !== 'object' && typeof impl !== 'function')) {
          throw new TypeError('能力实现必须是对象');
        }
        this.#registry.provide(name, id, impl);
      },

      /**
       * 订阅事件主题。必须在清单 `subscriptions` 中声明，否则抛错。
       * @returns {()=>void} 取消订阅
       */
      on: (topic, fn) => {
        assertAlive('host.on');
        if (!entry.manifest.subscriptions.includes(topic)) {
          throw new Error(`事件主题未在清单 subscriptions 中声明：${topic}`);
        }
        if (typeof fn !== 'function') throw new TypeError('事件 handler 必须是函数');
        return this.#bus.on(id, topic, fn);
      },

      /** 取消本插件在某主题上的全部订阅 */
      off: (topic) => {
        assertAlive('host.off');
        this.#bus.off(id, topic);
      },

      /**
       * 注册管道处理器。阶段必须在清单 `contributes.pipelines` 中声明，否则抛错。
       * @param {'Inbound'|'Outbound'} stage
       * @param {(message:any)=>({action:string, message?:any}|void)} fn
       */
      onPipeline: (stage, fn) => {
        assertAlive('host.onPipeline');
        const decl = entry.manifest.contributes.pipelines.find((p) => p.stage === stage);
        if (!decl) {
          throw new Error(`管道阶段未在清单 contributes.pipelines 中声明：${stage}`);
        }
        if (typeof fn !== 'function') throw new TypeError('管道 handler 必须是函数');
        this.#pipeline.register(id, stage, decl.priority, fn);
      },

      /**
       * 注册定时任务（P2 §4.3）：内核持 timer，到点调用 handler（进程内）或 ScheduleTick（进程外 SDK）。
       * 仅激活上下文有效；插件停用时内核自动清理。
       * @param {string} scheduleName 任务名（1–64 个 [A-Za-z0-9._-]）
       * @param {Function} fn handler(payload, {id,name,count})
       * @param {number} intervalMs 间隔/延迟（1000..86400000 的整数）
       * @param {{once?:boolean, payload?:any, id?:string}} [opts]
       * @returns {string} 任务 id（传给 host.unschedule）
       */
      schedule: (scheduleName, fn, intervalMs, opts = {}) => {
        assertAlive('host.schedule');
        if (typeof fn !== 'function') throw new TypeError('host.schedule 的 handler 必须是函数');
        const res = this.#scheduleRegister(entry, {
          name: scheduleName,
          intervalMs,
          once: !!opts.once,
          id: opts.id,
          payload: opts.payload,
          handler: fn,
        });
        return res.id;
      },
      unschedule: (sid) => {
        assertAlive('host.unschedule');
        this.#scheduleCancel(entry, sid);
      },

      /**
       * 以系统身份往频道发一条消息。需要 `chat.send` 权限。
       * @returns {{id:string, seq:number}}
       */
      send: (channelId, text, card = null, decor = null) => {
        assertAlive('host.send');
        requirePerm('ChatSend', 'host.send');
        if (!hub) throw new Error('host.send 不可用：内核未接入 Hub');
        let cardOut = card;
        if (card && typeof card === 'object' && !Array.isArray(card) && !card.plugin) {
          cardOut = { ...card, plugin: id }; // 卡片交互默认发给发送方插件
        }
        const res = hub.systemMessage(channelId, text, cardOut, decor);
        if (!res) throw new Error(`频道不存在：${channelId}`);
        return res;
      },

      /**
       * 定向发送给某个用户的所有已认证连接。需要 `chat.send`。
       * @returns {number} 送达的连接数
       */
      sendTo: (userId, env) => {
        assertAlive('host.sendTo');
        requirePerm('ChatSend', 'host.sendTo');
        if (!hub || typeof hub.sendToUser !== 'function') {
          throw new Error('host.sendTo 不可用：内核未接入 Hub');
        }
        if (typeof userId !== 'string' || !userId) throw new Error('host.sendTo: 缺 userId');
        const out = normalizeOutboundEnvelope(env, { from: 'server', to: userId });
        if (out.body && out.body.card && typeof out.body.card === 'object'
            && !Array.isArray(out.body.card) && !out.body.card.plugin) {
          out.body = { ...out.body, card: { ...out.body.card, plugin: id } }; // 卡片交互路由回发送插件
        }
        return hub.sendToUser(userId, out);
      },

      /**
       * 广播给所有已认证连接。需要 `chat.send`。
       * @returns {number} 送达的连接数
       */
      broadcast: (env) => {
        assertAlive('host.broadcast');
        requirePerm('ChatSend', 'host.broadcast');
        if (!hub || typeof hub.broadcast !== 'function') {
          throw new Error('host.broadcast 不可用：内核未接入 Hub');
        }
        const out = normalizeOutboundEnvelope(env, { from: 'server', to: '' });
        if (out.body && out.body.card && typeof out.body.card === 'object'
            && !Array.isArray(out.body.card) && !out.body.card.plugin) {
          out.body = { ...out.body, card: { ...out.body.card, plugin: id } }; // 卡片交互路由回发送插件
        }
        return hub.broadcast(out);
      },

      /**
       * 宿主 HTTP 服务：进程内插件可注册路由（handler(req, res)，Node 原生 req/res）。
       * - 路由需要 `net.listen` 权限；仅监听 127.0.0.1 的随机空闲端口（懒启动）。
       * - 所有路由统一鉴权：请求头 `x-xpr-token: <token>` 或 `Authorization: Bearer <token>`。
       * - 进程外插件不能用 route（handler 是函数，不能跨进程）；需要 HTTP 请自行 NetListen。
       */
      http: {
        get port() {
          return self.#httpPort;
        },
        get token() {
          return self.#httpToken;
        },
        /** 启动（若尚未启动）并返回 Promise<端口> */
        ready: () => self.#ensureHttpServer(),
        route: (method, path, handler) => {
          assertAlive('host.http.route');
          requirePerm('NetListen', 'host.http.route');
          if (typeof handler !== 'function') {
            throw new Error('host.http.route: handler 必须是函数（进程外插件请自行 NetListen）');
          }
          const m = typeof method === 'string' ? method.toUpperCase() : '';
          if (!['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD'].includes(m)) {
            throw new Error(`host.http.route: 不支持的 method：${String(method)}`);
          }
          if (typeof path !== 'string' || !path.startsWith('/') || path.includes('?') || path.includes('..')) {
            throw new Error('host.http.route: path 必须以 / 开头且不含 ? / ..');
          }
          const key = `${m} ${path}`;
          if (self.#httpRoutes.has(key)) throw new Error(`host.http.route: 路由已存在：${key}`);
          self.#httpRoutes.set(key, handler);
          self.#ensureHttpServer();
          return true;
        },
      },

      /**
       * 受限 Store 访问：只暴露语义化查询，**不暴露 DatabaseSync**。
       * 需要 `storage.read` 权限。
       */
      store: {
        getChannel: (channelId) => {
          assertAlive('host.store.getChannel');
          requirePerm('StorageRead', 'host.store.getChannel');
          return requireStore('host.store.getChannel').getChannel(channelId);
        },
        getUser: (userId) => {
          assertAlive('host.store.getUser');
          requirePerm('StorageRead', 'host.store.getUser');
          return requireStore('host.store.getUser').getUser(userId);
        },
        listChannels: () => {
          assertAlive('host.store.listChannels');
          requirePerm('StorageRead', 'host.store.listChannels');
          return requireStore('host.store.listChannels').listChannels();
        },
        listMembers: (channelId) => {
          assertAlive('host.store.listMembers');
          requirePerm('StorageRead', 'host.store.listMembers');
          return requireStore('host.store.listMembers').listMembers(channelId);
        },
        listMemberDetails: (channelId) => {
          assertAlive('host.store.listMemberDetails');
          requirePerm('StorageRead', 'host.store.listMemberDetails');
          return requireStore('host.store.listMemberDetails').listMemberDetails(channelId);
        },
        listUserChannels: (userId) => {
          assertAlive('host.store.listUserChannels');
          requirePerm('StorageRead', 'host.store.listUserChannels');
          return requireStore('host.store.listUserChannels').listUserChannels(userId);
        },
        getFile: (fileId) => {
          assertAlive('host.store.getFile');
          requirePerm('StorageRead', 'host.store.getFile');
          return requireStore('host.store.getFile').getFile(fileId);
        },
        addFile: (record) => {
          assertAlive('host.store.addFile');
          requirePerm('StorageWrite', 'host.store.addFile');
          const file = requireStore('host.store.addFile').addFile(record);
          // 契约事件 FileUploaded：文件入库后发布（白名单投影）
          if (file) {
            this.#bus.publish('FileUploaded', {
              id: file.id,
              name: file.name,
              size: file.size,
              sha256: file.sha256 ?? '',
            });
          }
          return file;
        },
        removeFile: (fileId) => {
          assertAlive('host.store.removeFile');
          requirePerm('StorageWrite', 'host.store.removeFile');
          const removed = requireStore('host.store.removeFile').removeFile(fileId);
          // 契约事件 FileDeleted：文件记录删除后发布
          if (removed) this.#bus.publish('FileDeleted', { id: fileId });
          return removed;
        },
        /**
         * 按协议落库一条消息（不自动广播）。需要 `storage.write`。
         * record: { id?, channel, text? | body?, sender?, kind?, ts?, replyTo?, via? }
         * 未给 sender 时用 `plugin:<id>`；未给 id 时生成 `s_` 前缀。
         */
        appendMessage: (record) => {
          assertAlive('host.store.appendMessage');
          requirePerm('StorageWrite', 'host.store.appendMessage');
          const s = requireStore('host.store.appendMessage');
          if (!isPlainObject(record)) throw new Error('host.store.appendMessage: record 必须是对象');
          const channel = typeof record.channel === 'string' ? record.channel : '';
          if (!channel) throw new Error('host.store.appendMessage: 缺 channel');
          if (!s.getChannel(channel)) throw new Error(`host.store.appendMessage: 频道不存在：${channel}`);
          let body = record.body;
          if (body === undefined) {
            const text = typeof record.text === 'string' ? record.text : '';
            if (!text) throw new Error('host.store.appendMessage: 缺 body 或 text');
            body = { kind: 'text', text };
          } else if (!isPlainObject(body)) {
            throw new Error('host.store.appendMessage: body 必须是对象');
          }
          if (JSON.stringify(body).length > 65536) {
            throw new Error('host.store.appendMessage: body 过大（>64 KiB）');
          }
          const kind = typeof record.kind === 'string' && record.kind
            ? record.kind
            : (typeof body.kind === 'string' && body.kind ? body.kind : 'text');
          const sender = typeof record.sender === 'string' && record.sender
            ? record.sender
            : `plugin:${id}`;
          const ts = Number.isSafeInteger(record.ts) && record.ts > 0 ? record.ts : Date.now();
          const idValue = typeof record.id === 'string' && record.id ? record.id : `s_${randomUUID()}`;
          const via = typeof record.via === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(record.via)
            ? record.via
            : null;
          const replyTo = typeof record.replyTo === 'string'
            ? record.replyTo
            : (typeof record.reply_to === 'string' ? record.reply_to : null);
          return s.appendMessage({ id: idValue, channel, sender, ts, kind, body, replyTo, via });
        },
        /**
         * 受限建表：仅允许 `plugin_` 前缀的表名与 TEXT/INTEGER/REAL/BLOB 列定义。
         * 需要 `storage.write`。列定义：[{ name, type }]（最多 32 列，名字唯一）。
         */
        ensureTable: (name, columns) => {
          assertAlive('host.store.ensureTable');
          requirePerm('StorageWrite', 'host.store.ensureTable');
          const s = requireStore('host.store.ensureTable');
          if (typeof name !== 'string' || !/^plugin_[a-z][a-z0-9_]{0,48}$/.test(name)) {
            throw new Error('host.store.ensureTable: 表名必须以 plugin_ 开头（小写字母/数字/下划线，≤54 字符）');
          }
          if (!Array.isArray(columns) || columns.length === 0 || columns.length > 32) {
            throw new Error('host.store.ensureTable: columns 必须是非空数组（最多 32 列）');
          }
          const types = new Set(['TEXT', 'INTEGER', 'REAL', 'BLOB']);
          const seen = new Set();
          const defs = columns.map((c) => {
            if (!isPlainObject(c)) throw new Error('host.store.ensureTable: 列定义非法');
            const n = c.name;
            const t = typeof c.type === 'string' ? c.type.toUpperCase() : '';
            if (typeof n !== 'string' || !/^[a-z][a-z0-9_]{0,32}$/.test(n)) {
              throw new Error(`host.store.ensureTable: 列名非法：${String(n)}`);
            }
            if (!types.has(t)) {
              throw new Error(`host.store.ensureTable: 列类型只允许 TEXT/INTEGER/REAL/BLOB：${String(c.type)}`);
            }
            if (seen.has(n)) throw new Error(`host.store.ensureTable: 列名重复：${n}`);
            seen.add(n);
            return `"${n}" ${t}`;
          });
          s.ensureTable(name, defs.join(', '));
          return true;
        },
      },

      /**
       * 插件私有配置（持久化在 ServerExPlugin/.config/<id>.json）。
       * 读需要 config.read，写需要 config.write。
       */
      config: {
        get: (key) => {
          assertAlive('host.config.get');
          requirePerm('ConfigRead', 'host.config.get');
          const cfg = this.#loadConfig(id);
          if (Object.prototype.hasOwnProperty.call(cfg, key)) return cfg[key];
          const f = configFields.find((x) => x.key === key);
          return f && f.hasDefault ? f.default : undefined;
        },
        set: (key, value) => {
          assertAlive('host.config.set');
          requirePerm('ConfigWrite', 'host.config.set');
          const f = configFields.find((x) => x.key === key);
          if (f) {
            if (f.type === 'string' || f.type === 'text') {
              if (typeof value !== 'string') throw new Error(`config.set: 字段 ${key} 需要字符串`);
            } else if (f.type === 'int') {
              if (!Number.isSafeInteger(value)) throw new Error(`config.set: 字段 ${key} 需要整数`);
            } else if (f.type === 'bool') {
              if (typeof value !== 'boolean') throw new Error(`config.set: 字段 ${key} 需要布尔值`);
            } else if (f.type === 'enum') {
              if (typeof value !== 'string' || !f.options.includes(value)) {
                throw new Error(`config.set: 字段 ${key} 必须是 ${f.options.join(' / ')} 之一`);
              }
            }
          }
          const cfg = this.#loadConfig(id);
          cfg[key] = value;
          this.#saveConfig(id, cfg);
        },
        /**
         * 按清单 contributes.configuration 生成配置模板：
         * 有 default 用 default，否则 string/text -> ''、int -> 0、bool -> false、enum -> 首个选项。
         */
        template: () => {
          assertAlive('host.config.template');
          requirePerm('ConfigRead', 'host.config.template');
          const out = {};
          for (const f of configFields) {
            if (f.hasDefault) out[f.key] = f.default;
            else if (f.type === 'int') out[f.key] = 0;
            else if (f.type === 'bool') out[f.key] = false;
            else if (f.type === 'enum') out[f.key] = f.options[0] ?? '';
            else out[f.key] = '';
          }
          return out;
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
    const dir = join(this.#pluginDir, '.config');
    mkdirSync(dir, { recursive: true });
    const file = this.#configFile(id);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(obj, null, 2));
    renameSync(tmp, file);
  }

  // -------------------------------------------------------------------------
  // 宿主 HTTP 服务（host.http）
  // -------------------------------------------------------------------------

  /** 懒启动宿主 HTTP 服务：仅监听 127.0.0.1 的随机空闲端口；@returns {Promise<number>} */
  #ensureHttpServer() {
    if (this.#httpReady) return this.#httpReady;
    const srv = http.createServer((req, res) => this.#handleHttp(req, res));
    srv.unref(); // 不因 HTTP 服务阻止进程退出（测试/收尾）
    this.#httpServer = srv;
    this.#httpReady = new Promise((resolve, reject) => {
      const onError = (err) => {
        this.#httpReady = null;
        this.#httpServer = null;
        try {
          srv.close();
        } catch {
          /* ignore */
        }
        reject(err);
      };
      srv.once('error', onError);
      srv.listen(0, '127.0.0.1', () => {
        srv.removeListener('error', onError);
        this.#httpPort = srv.address()?.port ?? 0;
        resolve(this.#httpPort);
      });
    });
    return this.#httpReady;
  }

  /** 处理插件注册的 HTTP 路由：精确路径 + 统一 token 鉴权 */
  #handleHttp(req, res) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const key = `${String(req.method ?? 'GET').toUpperCase()} ${url.pathname}`;
    const handler = this.#httpRoutes.get(key);
    if (!handler) {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'not_found' }));
      return;
    }
    const auth = req.headers?.authorization;
    const tokenOk = req.headers?.['x-xpr-token'] === this.#httpToken
      || (typeof auth === 'string' && auth === `Bearer ${this.#httpToken}`);
    if (!tokenOk) {
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    try {
      const out = handler(req, res);
      if (out && typeof out.catch === 'function') {
        out.catch(() => {
          if (!res.headersSent) {
            res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
          }
          if (!res.writableEnded) res.end(JSON.stringify({ error: 'handler_error' }));
        });
      }
    } catch (err) {
      this.#logger.error(`[xprs] HTTP 路由处理异常：${err?.message ?? err}`);
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      }
      if (!res.writableEnded) res.end(JSON.stringify({ error: 'handler_error' }));
    }
  }

  /** 关闭宿主 HTTP 服务（测试/收尾用） */
  async closeHttp() {
    if (!this.#httpServer) return;
    const srv = this.#httpServer;
    this.#httpServer = null;
    this.#httpReady = null;
    this.#httpPort = 0;
    await new Promise((resolve) => srv.close(() => resolve()));
  }
}

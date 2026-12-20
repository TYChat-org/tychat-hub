/**
 * 进程外插件宿主（XPR-Server S6）。
 *
 * 内核用当前 Node 运行时 spawn 插件的入口脚本，通过 stdio 上的
 * NDJSON（每行一个 JSON）JSON-RPC 2.0 通信：
 *
 *   内核 → 插件（请求）：{jsonrpc:"2.0", id, method:"Hello"|"Activate"|"Deactivate"|"Pipeline", params}
 *   插件 → 内核（请求）：{jsonrpc:"2.0", id, method:"HostCall", params:{method, args}}
 *   内核 → 插件（通知）：{jsonrpc:"2.0", method:"Event", params:{topic, payload}}
 *   响应：{jsonrpc:"2.0", id, result} 或 {jsonrpc:"2.0", id, error:{code, message}}
 *
 * 为什么是进程外：崩溃只死自己、可跨语言；代价是每次 HostApi 调用是一次 IPC 往返，
 * 并且插件拿不到内核内部对象（能力实现对象 provide 暂不支持进程外）。
 */

import { execFile, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** tasklist /FI "PID eq <pid>" /FO CSV /NH 输出 → 内存 KB（取不到返回 -1） */
export function parseTasklistMemoryKb(text) {
  const s = String(text || '').trim();
  if (!s) return -1;
  const line = s.split(/\r?\n/)[0];
  const cols = line.match(/"([^"]*)"/g);
  if (!cols || cols.length < 5) return -1;
  const mem = cols[cols.length - 1].replace(/"/g, '').trim();
  const m = mem.match(/([\d,]+)\s*(K|KB)?/i);
  if (!m) return -1;
  const kb = Number(m[1].replace(/,/g, ''));
  return Number.isFinite(kb) ? kb : -1;
}

/** Linux /proc/<pid>/status → VmRSS（KB；取不到返回 -1） */
export function parseProcStatusVmRssKb(text) {
  const m = String(text || '').match(/^VmRSS:\s+(\d+)\s+kB/m);
  return m ? Number(m[1]) : -1;
}

/** 子进程环境变量白名单（不让插件进程继承 Hub 的全部环境，如凭据/密钥） */
const ENV_ALLOW = [
  'PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC',
  'TEMP', 'TMP', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
  'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS', 'PROGRAMDATA',
];

/**
 * 构造子进程环境：白名单继承 + 插件标识。
 * @param {string} pluginId
 * @param {string} pluginDir
 */
function buildChildEnv(pluginId, pluginDir) {
  /** @type {Record<string, string>} */
  const env = {};
  for (const key of ENV_ALLOW) {
    if (process.env[key] !== undefined) env[key] = /** @type {string} */ (process.env[key]);
  }
  env.TYCHAT_PLUGIN_ID = pluginId;
  env.TYCHAT_PLUGIN_DIR = pluginDir;
  return env;
}

export class ProcessHost {
  /** stdout 单行缓冲上限：防止插件疯狂输出撑爆 Hub 内存 */
  static MAX_LINE_BYTES = 1024 * 1024;

  /** @type {import('node:child_process').ChildProcess|null} */
  #child = null;
  /** @type {string} */
  #pluginId;
  /** @type {string} */
  #entryFile;
  /** @type {string[]} */
  #args;
  /** @type {any} */
  #logger;
  /** @type {{memoryMb:number,maxOutputBytes:number,maxLifetimeMs:number,memoryPollMs:number}} */
  #limits;
  #outputBytes = 0;
  /** @type {any} */
  #watchTimer = null;
  /** @type {any} */
  #lifeTimer = null;
  #memCheckPending = false;
  #tripped = false;
  #nextId = 1;
  /** @type {Map<number, {resolve:Function, reject:Function, timer:any}>} */
  #pending = new Map();
  #buffer = '';
  /** @type {((method:string, args:any[])=>any)|null} */
  #hostCallHandler = null;
  /** @type {((info:object)=>void)|null} */
  #exitHandler = null;
  #alive = false;
  /** @type {Promise<any>|null} */
  #exitPromise = null;
  /** @type {((info:any)=>void)|null} */
  #resolveExit = null;

  /**
   * @param {{pluginId:string, entryFile:string, args?:string[], logger?:any, limits?:object}} options
   */
  constructor({ pluginId, entryFile, args = [], logger = null, limits = null }) {
    this.#pluginId = pluginId;
    this.#entryFile = entryFile;
    this.#args = Array.isArray(args) ? args.filter((a) => typeof a === 'string') : [];
    this.#logger = logger;
    const l = limits && typeof limits === 'object' ? limits : {};
    this.#limits = {
      memoryMb: Number.isInteger(l.memoryMb) && l.memoryMb >= 0 ? l.memoryMb : 1024,
      maxOutputBytes: Number.isInteger(l.maxOutputBytes) && l.maxOutputBytes > 0 ? l.maxOutputBytes : 32 * 1024 * 1024,
      maxLifetimeMs: Number.isInteger(l.maxLifetimeMs) && l.maxLifetimeMs > 0 ? l.maxLifetimeMs : 0,
      memoryPollMs: Number.isInteger(l.memoryPollMs) && l.memoryPollMs >= 200 ? l.memoryPollMs : 2000,
    };
  }

  get alive() {
    return this.#alive;
  }

  get pluginId() {
    return this.#pluginId;
  }

  /** 注册 HostCall 分发器（内核实现） */
  onHostCall(handler) {
    this.#hostCallHandler = handler;
  }

  /** 注册进程退出回调（内核用来把状态标为 Failed） */
  onExit(handler) {
    this.#exitHandler = handler;
  }

  /**
   * spawn 插件进程。返回 pid。
   * @returns {number}
   */
  start() {
    if (this.#child) throw new Error('ProcessHost 已启动');

    this.#exitPromise = new Promise((resolve) => {
      this.#resolveExit = resolve;
    });

    const pluginDir = dirname(this.#entryFile);
    const child = spawn(process.execPath, [this.#entryFile, ...this.#args], {
      // 插件进程的 cwd 固定为插件目录：相对路径不再落到 Hub 当前目录
      cwd: pluginDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: buildChildEnv(this.#pluginId, pluginDir),
    });

    this.#child = child;
    this.#alive = true;
    this.#outputBytes = 0;
    this.#tripped = false;
    this.#startWatchdogs();

    child.stdin.on('error', () => {
      /* 进程已退出时写 stdin 会 EPIPE，忽略 */
    });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.#onData(chunk));

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (!this.#countOutput(chunk)) return;
      for (const line of String(chunk).split('\n')) {
        if (line.trim()) {
          this.#logger?.info?.(`[plugin:${this.#pluginId}] ${line}`);
        }
      }
    });

    child.on('error', (err) => {
      this.#handleExit({ code: null, signal: null, error: err?.message ?? String(err) });
    });
    child.on('exit', (code, signal) => {
      this.#handleExit({ code, signal });
    });

    return child.pid ?? 0;
  }

  /**
   * 发一个请求并等响应。
   * @param {string} method
   * @param {any} params
   * @param {number} [timeoutMs=5000]
   */
  request(method, params, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const id = this.#nextId++;
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`RPC ${method} 超时（${timeoutMs}ms）`));
      }, timeoutMs);

      this.#pending.set(id, { resolve, reject, timer });

      try {
        this.#write({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        this.#pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  /** 发一个通知（不等响应），进程已退出时静默丢弃 */
  notify(method, params) {
    try {
      this.#write({ jsonrpc: '2.0', method, params });
    } catch {
      /* ignore */
    }
  }

  /**
   * 让子进程优雅退出：关闭 stdin，等 graceMs，超时 kill。
   */
  async shutdown(graceMs = 1500) {
    if (!this.#child) return;
    const child = this.#child;
    try {
      child.stdin.end();
    } catch {
      /* ignore */
    }

    await Promise.race([
      this.#exitPromise ?? Promise.resolve(),
      new Promise((resolve) => setTimeout(resolve, graceMs)),
    ]);

    if (this.#alive) {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      // 等退出事件跑完，避免留下 pending 状态
      await Promise.race([
        this.#exitPromise ?? Promise.resolve(),
        new Promise((resolve) => setTimeout(resolve, 300)),
      ]);
    }
  }

  // -------------------------------------------------------------------------

  // ---- 资源配额（P2 §4.4）：输出总量 / 最长存活 / 内存轮询 → 超限终止 + limitTripped ----
  #startWatchdogs() {
    this.#stopWatchdogs();
    if (this.#limits.maxLifetimeMs > 0) {
      this.#lifeTimer = setTimeout(() => {
        this.#trip(`运行超过最长存活时间 ${this.#limits.maxLifetimeMs}ms`);
      }, this.#limits.maxLifetimeMs);
      if (this.#lifeTimer?.unref) this.#lifeTimer.unref();
    }
    if (this.#limits.memoryMb > 0) {
      this.#watchTimer = setInterval(() => this.#checkMemory(), this.#limits.memoryPollMs);
      if (this.#watchTimer?.unref) this.#watchTimer.unref();
    }
  }

  #stopWatchdogs() {
    if (this.#lifeTimer) {
      clearTimeout(this.#lifeTimer);
      this.#lifeTimer = null;
    }
    if (this.#watchTimer) {
      clearInterval(this.#watchTimer);
      this.#watchTimer = null;
    }
  }

  #countOutput(chunk) {
    if (!this.#alive) return true;
    this.#outputBytes += Buffer.byteLength(String(chunk), 'utf8');
    if (this.#outputBytes > this.#limits.maxOutputBytes) {
      this.#trip(`输出总量超过上限 ${this.#limits.maxOutputBytes} 字节`);
      return false;
    }
    return true;
  }

  #checkMemory() {
    if (!this.#child || !this.#alive || this.#memCheckPending) return;
    const pid = this.#child.pid;
    if (!pid) return;
    this.#memCheckPending = true;
    const done = (kb) => {
      this.#memCheckPending = false;
      if (kb < 0 || !this.#alive) return;
      const bytes = kb * 1024;
      if (bytes > this.#limits.memoryMb * 1024 * 1024) {
        this.#trip(`内存 ${Math.round(bytes / 1048576)} MiB 超过上限 ${this.#limits.memoryMb} MiB`);
      }
    };
    if (process.platform === 'win32') {
      execFile('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true },
        (err, stdout) => done(err ? -1 : parseTasklistMemoryKb(stdout)));
    } else if (process.platform === 'linux') {
      try {
        done(parseProcStatusVmRssKb(readFileSync(`/proc/${pid}/status`, 'utf8')));
      } catch {
        done(-1);
      }
    } else {
      done(-1);
    }
  }

  #killTree() {
    const child = this.#child;
    if (!child) return;
    if (process.platform === 'win32' && child.pid) {
      try {
        const k = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        k.on('error', () => {
          try { child.kill(); } catch { /* ignore */ }
        });
      } catch {
        try { child.kill(); } catch { /* ignore */ }
      }
    } else {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
  }

  #trip(reason) {
    if (this.#tripped || !this.#alive) return;
    this.#tripped = true;
    this.#logger?.warn?.(`[plugin:${this.#pluginId}] 资源限制：${reason}，终止插件进程`);
    this.#killTree();
    this.#handleExit({ code: null, signal: null, error: `资源限制：${reason}`, limitTripped: true });
  }

  #write(obj) {
    if (!this.#child || !this.#alive) {
      throw new Error(`插件进程已退出：${this.#pluginId}`);
    }
    this.#child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  #onData(chunk) {
    if (!this.#countOutput(chunk)) return;
    this.#buffer += chunk;

    if (this.#buffer.length > ProcessHost.MAX_LINE_BYTES) {
      const child = this.#child;
      this.#logger?.warn?.(
        `[plugin:${this.#pluginId}] stdout 单行超过 ${ProcessHost.MAX_LINE_BYTES} 字节，终止插件进程`,
      );
      this.#handleExit({
        code: null,
        signal: null,
        error: `stdout 单行超过 ${ProcessHost.MAX_LINE_BYTES} 字节`,
      });
      try {
        child?.kill();
      } catch {
        /* ignore */
      }
      return;
    }

    let idx;
    while ((idx = this.#buffer.indexOf('\n')) >= 0) {
      const line = this.#buffer.slice(0, idx).replace(/\r$/, '');
      this.#buffer = this.#buffer.slice(idx + 1);
      if (!line.trim()) continue;

      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        this.#logger?.warn?.(
          `[plugin:${this.#pluginId}] 忽略非 JSON 输出：${line.slice(0, 200)}`,
        );
        continue;
      }
      this.#handleMessage(msg);
    }
  }

  #handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;

    // 插件发来的请求（HostCall）
    if (msg.id !== undefined && msg.method !== undefined) {
      this.#handleIncomingRequest(msg);
      return;
    }

    // 对我们请求的响应
    if (msg.id !== undefined) {
      const pending = this.#pending.get(msg.id);
      if (!pending) return;
      this.#pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) {
        pending.reject(new Error(msg.error.message ?? 'RPC 错误'));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // 通知（插件目前不发送；静默忽略）
  }

  async #handleIncomingRequest(msg) {
    try {
      if (msg.method !== 'HostCall') {
        throw new Error(`未知插件请求：${msg.method}`);
      }
      if (!this.#hostCallHandler) {
        throw new Error('HostCall 尚未就绪');
      }
      const p = msg.params ?? {};
      const result = await this.#hostCallHandler(
        p.method,
        Array.isArray(p.args) ? p.args : [],
      );
      this.#write({ jsonrpc: '2.0', id: msg.id, result });
    } catch (err) {
      try {
        this.#write({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32000, message: err?.message ?? String(err) },
        });
      } catch {
        /* ignore */
      }
    }
  }

  #handleExit(info) {
    this.#stopWatchdogs();
    const wasAlive = this.#alive;
    this.#alive = false;
    this.#child = null;

    for (const [, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.reject(
        new Error(`插件进程已退出（code=${info.code}, signal=${info.signal}）`),
      );
    }
    this.#pending.clear();

    if (this.#resolveExit) {
      this.#resolveExit(info);
      this.#resolveExit = null;
    }

    if (wasAlive) {
      const cb = this.#exitHandler;
      this.#exitHandler = null;
      if (cb) {
        try {
          cb(info);
        } catch {
          /* ignore */
        }
      }
    }
  }
}

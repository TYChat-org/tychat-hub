/**
 * server-plugin.json 的解析与校验（XPR-Server S0）。
 *
 * 只做纯数据校验，**不执行任何插件代码**。
 * 校验失败的插件只进入拒绝列表，不影响其它插件与 Hub。
 */

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

/** 契约版本，与 docs/server-plugin-kernel.md 保持一致 */
export const SERVER_API_VERSION = 1;

/** 清单大小上限 */
export const MAX_MANIFEST_BYTES = 64 * 1024;

/** v1 允许的权限名（未知权限只警告，不拒绝） */
export const KNOWN_PERMISSIONS = Object.freeze(
  new Set([
    'NetListen',
    'NetConnect',
    'StorageRead',
    'StorageWrite',
    'ChatSend',
    'AdminKick',
    'AdminBan',
    'ConfigRead',
    'ConfigWrite',
    'FileRead',
    'FileWrite',
  ]),
);

/** 管道阶段 */
export const PIPELINE_STAGES = Object.freeze(new Set(['Inbound', 'Outbound']));

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DEFAULT_ACTIVATE_TIMEOUT_MS = 5000;

/**
 * 把相对路径解析到插件目录内，越界返回 null。
 * @param {string} pluginDir
 * @param {unknown} relPath
 * @returns {string|null}
 */
export function resolveInside(pluginDir, relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0) return null;
  if (isAbsolute(relPath)) return null;

  const base = resolve(pluginDir);
  const abs = resolve(pluginDir, relPath);
  const rel = relative(base, abs);

  // rel 为空 = 指向目录本身；以 .. 开头 = 越界
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null;
  return abs;
}

/**
 * 校验一个已解析的清单对象。
 * @param {unknown} raw
 * @param {string} pluginDir 插件目录绝对路径
 * @returns {{valid:boolean, errors:string[], warnings:string[], manifest:object|null}}
 */
export function validateManifest(raw, pluginDir) {
  const errors = [];
  const warnings = [];

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, errors: ['清单必须是 JSON 对象'], warnings, manifest: null };
  }

  // ---- apiVersion ----
  if (!Number.isInteger(raw.apiVersion)) {
    errors.push('apiVersion 必须是整数');
  } else if (raw.apiVersion <= 0) {
    errors.push('apiVersion 必须为正整数');
  } else if (raw.apiVersion > SERVER_API_VERSION) {
    errors.push(`apiVersion ${raw.apiVersion} 高于当前内核支持的 ${SERVER_API_VERSION}`);
  }

  // ---- 身份 ----
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!ID_RE.test(id)) errors.push('id 非法（1-64 位字母数字、下划线、连字符）');

  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name) errors.push('缺少 name');

  const version = typeof raw.version === 'string' ? raw.version.trim() : '';
  if (!version) errors.push('缺少 version');

  // ---- runtime ----
  let runtime = null;
  if (!raw.runtime || typeof raw.runtime !== 'object' || Array.isArray(raw.runtime)) {
    errors.push('缺少 runtime');
  } else {
    const type = raw.runtime.type;
    if (type !== 'in-process' && type !== 'process') {
      errors.push(`不支持的 runtime.type：${String(type)}（支持 in-process / process）`);
    }

    const entryAbs = resolveInside(pluginDir, raw.runtime.entry);
    if (!entryAbs) {
      errors.push('runtime.entry 非法或越出插件目录');
    } else if (!existsSync(entryAbs) || !statSync(entryAbs).isFile()) {
      errors.push('runtime.entry 文件不存在');
    }

    const args = [];
    if (raw.runtime.args !== undefined) {
      if (!Array.isArray(raw.runtime.args)) {
        errors.push('runtime.args 必须是数组');
      } else {
        for (const a of raw.runtime.args) {
          if (typeof a !== 'string') errors.push('runtime.args 项必须是字符串');
          else args.push(a);
        }
      }
    }

    // ---- 进程外资源配额（P2 §4.4，runtime.limits，全部可选）----
    const limits = {
      memoryMb: 1024,
      maxOutputBytes: 32 * 1024 * 1024,
      maxLifetimeMs: 0,
      maxTrips: 3,
      tripWindowMs: 5 * 60 * 1000,
      memoryPollMs: 2000,
    };
    const limitsRaw = raw.runtime.limits;
    if (limitsRaw !== undefined) {
      if (limitsRaw === null || typeof limitsRaw !== 'object' || Array.isArray(limitsRaw)) {
        errors.push('runtime.limits 必须是对象');
      } else {
        const intIn = (key, min, max) => {
          const v = limitsRaw[key];
          if (v === undefined) return;
          if (!Number.isInteger(v) || v < min || v > max) {
            errors.push(`runtime.limits.${key} 必须是 ${min}..${max} 的整数`);
            return;
          }
          limits[key] = v;
        };
        intIn('memoryMb', 0, 65536);            // 0 = 不检查内存
        intIn('maxOutputBytes', 1024, 2147483647);
        intIn('maxLifetimeMs', 1000, 2147483647); // 缺省 0 = 不限存活时间
        intIn('maxTrips', 1, 100);
        intIn('tripWindowMs', 1000, 86400000);
        intIn('memoryPollMs', 200, 600000);
      }
    }

    const timeout = raw.runtime.activateTimeoutMs;
    runtime = {
      type: type === 'process' ? 'process' : 'in-process',
      entry: entryAbs ? relative(resolve(pluginDir), entryAbs) : null,
      args,
      activateTimeoutMs:
        Number.isInteger(timeout) && timeout > 0 ? timeout : DEFAULT_ACTIVATE_TIMEOUT_MS,
      limits,
    };
  }

  // ---- requires ----
  const serverApi = raw.requires?.serverApi;
  if (serverApi !== undefined) {
    if (!Number.isInteger(serverApi) || serverApi <= 0 || serverApi > SERVER_API_VERSION) {
      errors.push(`requires.serverApi 不受支持：${String(serverApi)}`);
    }
  }

  const requiresPlugins = [];
  if (raw.requires?.plugins !== undefined) {
    if (!Array.isArray(raw.requires.plugins)) {
      errors.push('requires.plugins 必须是数组');
    } else {
      for (const p of raw.requires.plugins) {
        if (typeof p === 'string' && p.length > 0 && !requiresPlugins.includes(p)) {
          requiresPlugins.push(p);
        }
      }
    }
  }

  // ---- permissions（未知权限只警告）----
  const permissions = [];
  if (raw.permissions !== undefined) {
    if (!Array.isArray(raw.permissions)) {
      errors.push('permissions 必须是数组');
    } else {
      for (const p of raw.permissions) {
        if (typeof p !== 'string') {
          errors.push('permissions 项必须是字符串');
          continue;
        }
        if (KNOWN_PERMISSIONS.has(p)) {
          if (!permissions.includes(p)) permissions.push(p);
        } else {
          warnings.push(`未知权限（已忽略）：${p}`);
        }
      }
    }
  }

  // ---- subscriptions ----
  const subscriptions = [];
  if (raw.subscriptions !== undefined) {
    if (!Array.isArray(raw.subscriptions)) {
      errors.push('subscriptions 必须是数组');
    } else {
      for (const s of raw.subscriptions) {
        if (typeof s === 'string' && s.length > 0 && !subscriptions.includes(s)) {
          subscriptions.push(s);
        }
      }
    }
  }

  // ---- contributes ----
  const capabilities = [];
  const pipelines = [];
  const configFields = [];
  if (raw.contributes !== undefined) {
    if (!raw.contributes || typeof raw.contributes !== 'object' || Array.isArray(raw.contributes)) {
      errors.push('contributes 必须是对象');
    } else {
      const c = raw.contributes;
      if (c.capabilities !== undefined) {
        if (!Array.isArray(c.capabilities)) {
          errors.push('contributes.capabilities 必须是数组');
        } else {
          for (const cap of c.capabilities) {
            if (typeof cap === 'string' && cap.length > 0 && !capabilities.includes(cap)) {
              capabilities.push(cap);
            }
          }
        }
      }

      if (c.pipelines !== undefined) {
        if (!Array.isArray(c.pipelines)) {
          errors.push('contributes.pipelines 必须是数组');
        } else {
          for (const p of c.pipelines) {
            if (!p || typeof p !== 'object' || !PIPELINE_STAGES.has(p.stage)) {
              errors.push('contributes.pipelines 的 stage 必须是 inbound 或 outbound');
              continue;
            }
            pipelines.push({
              stage: p.stage,
              priority: Number.isInteger(p.priority) ? p.priority : 100,
            });
          }
        }
      }

      // contributes.configuration（配置 schema：类型/枚举校验 + 默认值 + 模板）
      if (c.configuration !== undefined) {
        const cfg = c.configuration;
        if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
          errors.push('contributes.configuration 必须是对象');
        } else if (cfg.fields !== undefined) {
          if (!Array.isArray(cfg.fields)) {
            errors.push('contributes.configuration.fields 必须是数组');
          } else {
            const seenKeys = new Set();
            for (const f of cfg.fields) {
              if (!f || typeof f !== 'object' || Array.isArray(f)) {
                warnings.push('configuration.fields 项必须是对象（已忽略）');
                continue;
              }
              const key = typeof f.key === 'string' ? f.key.trim() : '';
              if (!/^[A-Za-z0-9._:-]{1,128}$/.test(key)) {
                warnings.push(`configuration 字段 key 非法（已忽略）：${String(f.key)}`);
                continue;
              }
              if (seenKeys.has(key)) {
                warnings.push(`configuration 字段 key 重复（已忽略）：${key}`);
                continue;
              }
              let type = typeof f.type === 'string' ? f.type.toLowerCase() : 'string';
              if (!['string', 'text', 'int', 'bool', 'enum'].includes(type)) type = 'string';
              let options = [];
              if (Array.isArray(f.options)) {
                options = f.options.filter((o) => typeof o === 'string');
              }
              if (type === 'enum' && options.length === 0) type = 'string';
              seenKeys.add(key);
              configFields.push({
                key,
                type,
                title: typeof f.title === 'string' && f.title.trim() ? f.title.trim().slice(0, 120) : key,
                description: typeof f.description === 'string' ? f.description.slice(0, 500) : '',
                secret: f.secret === true,
                options,
                hasDefault: Object.prototype.hasOwnProperty.call(f, 'default'),
                default: f.default,
              });
            }
          }
        }
      }
    }
  }

  const manifest = {
    apiVersion: raw.apiVersion,
    id,
    name,
    version,
    description: typeof raw.description === 'string' ? raw.description : '',
    author: typeof raw.author === 'string' ? raw.author : '',
    runtime,
    requires: { serverApi: serverApi ?? SERVER_API_VERSION, plugins: requiresPlugins },
    permissions,
    subscriptions,
    contributes: { capabilities, pipelines },
    configFields,
    dir: resolve(pluginDir),
  };

  return { valid: errors.length === 0, errors, warnings, manifest };
}

/**
 * 读取并校验插件目录下的 server-plugin.json。
 * @param {string} pluginDir
 * @returns {{valid:boolean, errors:string[], warnings:string[], manifest:object|null}}
 */
export function parseManifestFile(pluginDir) {
  const path = join(pluginDir, 'server-plugin.json');

  if (!existsSync(path)) {
    return { valid: false, errors: ['缺少 server-plugin.json'], warnings: [], manifest: null };
  }

  let size = 0;
  try {
    size = statSync(path).size;
  } catch (err) {
    return {
      valid: false,
      errors: [`无法读取 server-plugin.json：${err.message}`],
      warnings: [],
      manifest: null,
    };
  }
  if (size > MAX_MANIFEST_BYTES) {
    return {
      valid: false,
      errors: [`server-plugin.json 超过 ${MAX_MANIFEST_BYTES} 字节`],
      warnings: [],
      manifest: null,
    };
  }

  let buffer;
  let raw;
  try {
    buffer = readFileSync(path);
    raw = JSON.parse(buffer.toString('utf8'));
  } catch (err) {
    return {
      valid: false,
      errors: [`server-plugin.json 不是合法 JSON：${err.message}`],
      warnings: [],
      manifest: null,
    };
  }

  const result = validateManifest(raw, pluginDir);
  if (result.manifest) {
    // 目录指纹：清单 + 插件目录内全部代码/静态文件（跳过 .trusted/.config 等运行期目录）。
    // 只哈希清单的话，改入口脚本不会让信任失效——评审指出的漏洞。
    result.manifest.hash = hashPluginDir(pluginDir, buffer);
  }
  return result;
}

/**
 * 插件目录内容指纹（sha256）。
 * 覆盖 server-plugin.json（原始字节）与目录内全部文件（相对路径 + 内容），
 * 跳过以 `.` 开头的目录/文件（.trusted、.config 等运行期数据）。
 * @param {string} pluginDir
 * @param {Buffer} manifestBuffer
 * @returns {string}
 */
function hashPluginDir(pluginDir, manifestBuffer) {
  const hash = createHash('sha256');
  hash.update('manifest\0');
  hash.update(manifestBuffer);

  const walk = (dir, rel) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue; // 运行期数据目录
      if (rel === '' && entry.name === 'server-plugin.json') continue; // 已计入
      const abs = join(dir, entry.name);
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      let st;
      try {
        st = statSync(abs);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(abs, relPath);
        continue;
      }
      if (!st.isFile()) continue;
      hash.update('\0file\0');
      hash.update(relPath);
      hash.update('\0');
      try {
        hash.update(readFileSync(abs));
      } catch {
        /* 读不到就只计路径 */
      }
    }
  };
  walk(pluginDir, '');
  return hash.digest('hex');
}

/**
 * XPR-Server 内核（S0：扫描 + 校验 + 登记）。
 *
 * 本阶段**只读文件系统、不执行任何插件代码**。
 * 后续 S1 会在这里接入 activate/deactivate 生命周期。
 */

import { EventEmitter } from 'node:events';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { parseManifestFile } from './manifest.js';

export const PLUGIN_DIR_NAME = 'ServerExPlugin';

export class ServerKernel extends EventEmitter {
  /** @type {Map<string, {manifest: object, state: string, dir: string, warnings: string[]}>} */
  #plugins = new Map();
  /** @type {{dir: string, id: string, reason: string}[]} */
  #rejections = [];
  /** @type {string} */
  #pluginDir;

  /**
   * @param {{hubDir: string}} options hubDir = Hub 安装目录（其下是 ServerExPlugin/）
   */
  constructor({ hubDir } = {}) {
    super();
    if (!hubDir || typeof hubDir !== 'string') {
      throw new Error('ServerKernel 需要 hubDir');
    }
    this.#pluginDir = join(hubDir, PLUGIN_DIR_NAME);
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
   * 幂等：每次调用清空上一次结果重新扫描。
   * @returns {number} 合法插件数
   */
  scan() {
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
}

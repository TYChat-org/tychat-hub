/**
 * 清单哈希信任存储（XPR-Server S4）。
 *
 * 记录存在 ServerExPlugin/.trusted/<id>.json：
 *   { "hash": "<server-plugin.json 的 sha256>", "confirmedAt": 1700000000000 }
 *
 * 时机：
 *   - 首次启用 / 清单发生变化 → 需要管理员确认（`trustPolicy: 'enforce'` 时拒绝激活）
 *   - 管理员用控制台命令 `trust <id>` 确认当前清单
 *   - 插件升级后哈希对不上 → 自动要求重新确认
 *
 * 注意：这不是安全沙箱。进程内插件仍可绕过 HostApi 直接 require 原生模块；
 * 这里做的是「清单内容是否被管理员认过」的记账。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export class TrustStore {
  /** @type {string} */
  #dir;

  /**
   * @param {string} pluginDir ServerExPlugin 目录
   */
  constructor(pluginDir) {
    this.#dir = join(pluginDir, '.trusted');
  }

  get dir() {
    return this.#dir;
  }

  /** @returns {{hash:string, confirmedAt:number}|null} */
  record(id) {
    const file = join(this.#dir, `${id}.json`);
    if (!existsSync(file)) return null;
    try {
      const obj = JSON.parse(readFileSync(file, 'utf8'));
      if (!obj || typeof obj.hash !== 'string') return null;
      return { hash: obj.hash, confirmedAt: Number(obj.confirmedAt) || 0 };
    } catch {
      return null;
    }
  }

  /** 记下「这个插件当前的清单哈希已被管理员确认」 */
  confirm(id, hash) {
    mkdirSync(this.#dir, { recursive: true });
    const file = join(this.#dir, `${id}.json`);
    const tmp = `${file}.${process.pid}.tmp`;
    // 原子写：临时文件 + rename，避免写到一半留下损坏的信任记录
    writeFileSync(tmp, JSON.stringify({ hash, confirmedAt: Date.now() }, null, 2));
    renameSync(tmp, file);
  }

  /** 撤销信任 */
  revoke(id) {
    // 用 unlinkSync 而不是 rmSync：本机 Node 24 上 rmSync(force) 会报 ok 却不删文件
    const file = join(this.#dir, `${id}.json`);
    try {
      unlinkSync(file);
    } catch {
      /* 不存在则忽略 */
    }
  }
}

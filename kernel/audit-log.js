// 审计落盘（P2 §4.3）：<dataDir>/audit/audit.jsonl，超过 maxBytes 轮转，保留最多 maxFiles 个历史文件。
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

export class AuditFile {
  /**
   * @param {string} dir 审计目录（如 <dataDir>/audit）
   * @param {{maxBytes?:number, maxFiles?:number}} [opts]
   */
  constructor(dir, { maxBytes = 1024 * 1024, maxFiles = 3 } = {}) {
    this.dir = dir;
    this.base = join(dir, 'audit.jsonl');
    this.maxBytes = Math.max(1, Number(maxBytes) || 1024 * 1024);
    this.maxFiles = Math.max(1, Math.floor(Number(maxFiles) || 3));
  }

  /** 追加一条记录（写前按需轮转）。目录不存在时自动创建。 */
  append(rec) {
    const line = `${JSON.stringify(rec)}\n`;
    this.#rotateIfNeeded(Buffer.byteLength(line));
    mkdirSync(this.dir, { recursive: true });
    appendFileSync(this.base, line, 'utf8');
  }

  #rotateIfNeeded(lineBytes) {
    let size = 0;
    try {
      size = statSync(this.base).size;
    } catch {
      return; // 还没有当前文件
    }
    if (size + lineBytes <= this.maxBytes) return;
    const oldest = `${this.base}.${this.maxFiles}`;
    try {
      rmSync(oldest, { force: true });
    } catch { /* 忽略清理失败 */ }
    for (let i = this.maxFiles - 1; i >= 1; i--) {
      const from = `${this.base}.${i}`;
      if (existsSync(from)) renameSync(from, `${this.base}.${i + 1}`);
    }
    renameSync(this.base, `${this.base}.1`);
  }

  /** 读取全部历史文件（最老→最新）并解析；坏行跳过。 */
  readAll() {
    const files = [];
    for (let i = this.maxFiles; i >= 1; i--) {
      const p = `${this.base}.${i}`;
      if (existsSync(p)) files.push(p);
    }
    if (existsSync(this.base)) files.push(this.base);
    const out = [];
    for (const f of files) {
      let text = '';
      try {
        text = readFileSync(f, 'utf8');
      } catch {
        continue;
      }
      for (const line of text.split('\n')) {
        const s = line.trim();
        if (!s) continue;
        try {
          const rec = JSON.parse(s);
          if (rec && typeof rec === 'object') out.push(rec);
        } catch { /* 坏行跳过 */ }
      }
    }
    return out;
  }
}

/** 按过滤条件筛选审计记录（pluginId/action/permission 精确匹配；sinceTs 含端点）。 */
export function filterAudit(list, { pluginId, action, permission, sinceTs } = {}) {
  return list.filter((r) => {
    if (pluginId !== undefined && r.pluginId !== pluginId) return false;
    if (action !== undefined && r.action !== action) return false;
    if (permission !== undefined && r.permission !== permission) return false;
    if (sinceTs !== undefined && !(Number(r.ts) >= Number(sinceTs))) return false;
    return true;
  });
}

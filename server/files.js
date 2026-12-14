/**
 * 文件传输服务（HTTP）。
 *
 * 为什么单独走 HTTP 而不复用 TCP 聊天连接：
 *   大文件会长时间占住连接，阻塞消息收发；HTTP 天然支持流式上传/下载、
 *   断点续传和浏览器直接打开。
 *
 * 鉴权：Hub 在 auth.ok 时下发 file_token，HTTP 请求带
 *       Authorization: Bearer <token>。连接断开即失效。
 */

import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';

export const DEFAULT_MAX_FILE_SIZE = 200 * 1024 * 1024; // 200 MiB
export const DEFAULT_FILE_DIR = 'files';

/**
 * 解析单段 Range。
 *
 * @returns {null}    没有 Range / 多段 / 格式怪异 —— 视为要整个文件（200）
 *          {start,end} 合法区间（206）
 *          false      起点越界 —— 回 416，客户端据此丢弃本地残片重下
 */
function parseRange(header, size) {
  if (!header || size <= 0) return null;

  // 只支持单段；多段（bytes=0-1,3-4）按"不支持"处理，回退整文件
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m) return null;

  const rawStart = m[1];
  const rawEnd = m[2];
  if (rawStart === '' && rawEnd === '') return null;

  let start;
  let end;

  if (rawStart === '') {
    // bytes=-500：最后 500 字节
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === '' ? size - 1 : Number(rawEnd);
  }

  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (start >= size) return false; // 416
  if (end >= size) end = size - 1;
  if (end < start) return false;
  return { start, end };
}

export class FileService {
  #server = null;
  #store;
  #dir;
  #maxSize;
  #log;

  /** @type {Map<string, string>} token -> userId */
  #tokens = new Map();
  /** @type {Map<string, string>} userId -> token（便于按用户撤销） */
  #userTokens = new Map();

  #port = 0;

  constructor({ store, dir, maxSize = DEFAULT_MAX_FILE_SIZE, logger = console } = {}) {
    if (!store) throw new Error('FileService 需要 store');
    if (!dir) throw new Error('FileService 需要 dir');
    this.#store = store;
    this.#dir = dir;
    this.#maxSize = maxSize;
    this.#log = logger;
  }

  get port() {
    return this.#port;
  }

  get maxSize() {
    return this.#maxSize;
  }

  // -------------------------------------------------------------------------
  // Token
  // -------------------------------------------------------------------------

  /** 为用户签发文件访问令牌（同一用户重复登录会替换旧令牌） */
  issueToken(userId) {
    const old = this.#userTokens.get(userId);
    if (old) this.#tokens.delete(old);

    const token = randomBytes(24).toString('hex');
    this.#tokens.set(token, userId);
    this.#userTokens.set(userId, token);
    return token;
  }

  revokeToken(token) {
    const userId = this.#tokens.get(token);
    if (userId === undefined) return;
    this.#tokens.delete(token);
    if (this.#userTokens.get(userId) === token) this.#userTokens.delete(userId);
  }

  revokeUser(userId) {
    const token = this.#userTokens.get(userId);
    if (token) this.revokeToken(token);
  }

  // -------------------------------------------------------------------------
  // 生命周期
  // -------------------------------------------------------------------------

  async start(port) {
    if (this.#server) throw new Error('FileService 已经启动');

    await mkdir(this.#dir, { recursive: true });

    this.#server = http.createServer((req, res) => this.#route(req, res));
    this.#server.on('error', (err) => this.#log.error(`[files] ${err.message}`));

    await new Promise((resolve, reject) => {
      const onError = (err) => {
        this.#server?.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        this.#server?.off('error', onError);
        resolve();
      };
      this.#server.once('error', onError);
      this.#server.once('listening', onListening);
      this.#server.listen(port, '0.0.0.0');
    });

    this.#port = /** @type {import('node:net').AddressInfo} */ (this.#server.address()).port;
    this.#log.info(`[files] HTTP ${this.#port} 就绪，目录 ${this.#dir}`);
    return this.#port;
  }

  async stop() {
    if (!this.#server) return;
    const server = this.#server;
    this.#server = null;

    for (const token of [...this.#tokens.keys()]) this.revokeToken(token);

    await new Promise((resolve) => server.close(() => resolve()));
  }

  // -------------------------------------------------------------------------
  // 路由
  // -------------------------------------------------------------------------

  async #route(req, res) {
    // 内网工具，放开 CORS 便于将来做 Web 客户端
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, X-TyChat-Filename, Content-Type');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      const url = new URL(req.url ?? '/', 'http://localhost');

      if (url.pathname === '/api/health') {
        this.#json(res, 200, { ok: true, maxSize: this.#maxSize });
        return;
      }

      const auth = this.#authOf(req);
      if (!auth) {
        this.#json(res, 401, { error: 'unauthorized' });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/files') {
        await this.#handleUpload(req, res, auth.userId);
        return;
      }

      const m = url.pathname.match(/^\/api\/files\/([A-Za-z0-9_\-]+)$/);
      if (req.method === 'GET' && m) {
        await this.#handleDownload(req, res, m[1]);
        return;
      }

      this.#json(res, 404, { error: 'not_found' });
    } catch (err) {
      this.#log.error(`[files] 请求处理失败: ${err.message}`);
      if (!res.headersSent) this.#json(res, 500, { error: 'server_error' });
    }
  }

  /** @returns {{userId:string, token:string}|null} */
  #authOf(req) {
    const header = req.headers['authorization'] ?? '';
    let token = '';
    if (typeof header === 'string' && header.startsWith('Bearer ')) {
      token = header.slice(7).trim();
    }
    if (!token) {
      const url = new URL(req.url ?? '/', 'http://localhost');
      token = url.searchParams.get('token') ?? '';
    }
    const userId = this.#tokens.get(token);
    return userId ? { userId, token } : null;
  }

  // -------------------------------------------------------------------------
  // 上传
  // -------------------------------------------------------------------------

  async #handleUpload(req, res, userId) {
    const rawName = req.headers['x-tychat-filename'];
    let name = 'file';
    if (typeof rawName === 'string' && rawName.length > 0) {
      try {
        name = decodeURIComponent(rawName);
      } catch {
        name = rawName;
      }
    }
    name = name.slice(0, 255);

    const declared = Number(req.headers['content-length'] ?? 0);
    if (declared > this.#maxSize) {
      this.#json(res, 413, { error: 'too_large', limit: this.#maxSize });
      req.destroy();
      return;
    }

    const id = `f_${randomBytes(8).toString('hex')}`;
    const path = join(this.#dir, id);

    const hash = createHash('sha256');
    const ws = createWriteStream(path);

    let size = 0;
    let aborted = false;

    const fail = (status, payload) => {
      if (aborted) return;
      aborted = true;
      ws.destroy();
      unlink(path).catch(() => {});
      if (!res.headersSent) this.#json(res, status, payload);
    };

    req.on('data', (chunk) => {
      if (aborted) return;
      size += chunk.length;
      if (size > this.#maxSize) {
        fail(413, { error: 'too_large', limit: this.#maxSize });
        req.destroy();
        return;
      }
      hash.update(chunk);
      if (!ws.write(chunk)) req.pause();
    });

    ws.on('drain', () => req.resume());

    req.on('end', () => {
      if (aborted) return;
      ws.end(() => {
        const sha256 = hash.digest('hex');
        const mime = typeof req.headers['content-type'] === 'string'
          ? req.headers['content-type']
          : 'application/octet-stream';

        try {
          this.#store.addFile({ id, name, size, mime, sha256, owner: userId });
        } catch (err) {
          unlink(path).catch(() => {});
          this.#json(res, 500, { error: 'store_failed' });
          return;
        }

        this.#log.info(`[files] 上传 ${name} (${size} B) <- ${userId}`);
        this.#json(res, 200, { id, name, size, sha256, mime });
      });
    });

    req.on('error', () => fail(400, { error: 'bad_request' }));
    ws.on('error', () => fail(500, { error: 'write_failed' }));
  }

  // -------------------------------------------------------------------------
  // 下载
  // -------------------------------------------------------------------------

  async #handleDownload(req, res, id) {
    const meta = this.#store.getFile(id);
    if (!meta) {
      this.#json(res, 404, { error: 'not_found' });
      return;
    }

    const path = join(this.#dir, id);
    let st;
    try {
      st = await stat(path);
    } catch {
      this.#json(res, 404, { error: 'file_missing' });
      return;
    }

    const encoded = encodeURIComponent(meta.name);
    const size = st.size;
    const range = parseRange(req.headers.range, size);

    // 起点越界（本地残片比文件还大，通常是文件被换过）：
    // 回 416 并告知真实大小，客户端丢弃残片重下
    if (range === false) {
      res.writeHead(416, {
        'Content-Range': `bytes */${size}`,
        'Accept-Ranges': 'bytes',
      });
      res.end();
      return;
    }

    const baseHeaders = {
      'Content-Type': meta.mime || 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Content-Disposition': `attachment; filename*=UTF-8''${encoded}`,
      'X-TyChat-Sha256': meta.sha256 ?? '',
    };

    if (range) {
      const { start, end } = range;
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Length': end - start + 1,
        'Content-Range': `bytes ${start}-${end}/${size}`,
      });

      const stream = createReadStream(path, { start, end });
      stream.on('error', () => res.destroy());
      stream.pipe(res);
      return;
    }

    res.writeHead(200, { ...baseHeaders, 'Content-Length': size });

    const stream = createReadStream(path);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  }

  // -------------------------------------------------------------------------

  #json(res, status, payload) {
    if (res.headersSent) return;
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': body.length,
    });
    res.end(body);
  }
}

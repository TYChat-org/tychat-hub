/**
 * SQLite 存储层（node:sqlite，零原生依赖）。
 *
 * 设计要点：
 *  - 全局单调 seq 由独立的 `seqs` 表 AUTOINCREMENT 分配，消息与 seq 同事务写入
 *  - 消息按 `id` 幂等：同一 id 重复写入返回首次分配的 seq，不产生重复行
 *  - 补拉一律 `WHERE channel=? AND seq>? ORDER BY seq ASC LIMIT n`，多取一行判断 has_more
 *  - node:sqlite 返回的行是 null-prototype 对象，统一转成普通对象再对外暴露
 */

import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { MSG, SYNC_BATCH_LIMIT, SYNC_BATCH_MAX } from './constants.js';

const SCHEMA_VERSION = 3;
const DEFAULT_CHANNEL = '#general';

const DDL = `
CREATE TABLE IF NOT EXISTS users (
  id        TEXT    PRIMARY KEY,
  name      TEXT    NOT NULL,
  pubkey    TEXT,
  last_seen INTEGER NOT NULL DEFAULT 0,
  banned    INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS channels (
  id         TEXT    PRIMARY KEY,
  name       TEXT    NOT NULL,
  kind       TEXT    NOT NULL CHECK (kind IN ('channel','dm')),
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS members (
  channel   TEXT    NOT NULL,
  user      TEXT    NOT NULL,
  role      TEXT    NOT NULL DEFAULT 'member',
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (channel, user)
);

CREATE TABLE IF NOT EXISTS seqs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT
);

CREATE TABLE IF NOT EXISTS messages (
  id       TEXT    PRIMARY KEY,
  channel  TEXT    NOT NULL,
  sender   TEXT    NOT NULL,
  seq      INTEGER NOT NULL,
  ts       INTEGER NOT NULL,
  kind     TEXT    NOT NULL,
  body     TEXT    NOT NULL,
  reply_to TEXT,
  via      TEXT
);

CREATE INDEX IF NOT EXISTS idx_messages_channel_seq ON messages(channel, seq);
CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(sender);

CREATE TABLE IF NOT EXISTS cursors (
  user          TEXT    NOT NULL,
  channel       TEXT    NOT NULL,
  last_read_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user, channel)
);

CREATE TABLE IF NOT EXISTS files (
  id         TEXT    PRIMARY KEY,
  name       TEXT    NOT NULL,
  size       INTEGER NOT NULL,
  mime       TEXT,
  sha256     TEXT,
  owner      TEXT    NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_files_owner ON files(owner);
`;

export class Store {
  /** @type {DatabaseSync} */
  #db;
  /** @type {Record<string, import('node:sqlite').StatementSync>} */
  #s = {};

  /**
   * @param {string} path 数据库文件路径；`:memory:` 表示内存库
   */
  constructor(path = ':memory:') {
    // SQLite 不会自动创建父目录，目录缺失时会报
    // "unable to open database file"（errcode 14），这里补目录并做可写自检。
    if (path !== ':memory:') {
      // 粘贴路径时经常带引号/空格，先清理
      path = String(path).trim().replace(/^["']|["']$/g, '');

      // 统一转绝对路径：相对路径会落到 node 的 cwd，而 cwd 可能是只读的插件目录
      const abs = resolve(path);
      const dir = dirname(abs);

      try {
        mkdirSync(dir, { recursive: true });
      } catch (err) {
        throw new Error(`无法创建数据库目录「${dir}」：${err.message}`);
      }

      // 目录存在 ≠ 可写：用探针文件确认（Windows 上 ACL/只读很常见）
      const probe = `${dir}/.tychat-write-probe`;
      try {
        writeFileSync(probe, 'x');
        unlinkSync(probe);
      } catch (err) {
        throw new Error(
          `数据库目录不可写：「${dir}」（${err.code || err.message}）。` +
            `数据库文件：${abs}；当前工作目录：${process.cwd()}`,
        );
      }

      path = abs;
    }

    try {
      this.#db = new DatabaseSync(path);
    } catch (err) {
      throw new Error(
        `无法打开数据库「${path}」：${err.message}` +
          `（errcode ${err.errcode ?? '?'}；目录存在=${existsSync(dirname(resolve(path)))}；` +
          `cwd=${process.cwd()}）`,
      );
    }
    this.#db.exec('PRAGMA journal_mode = WAL');
    this.#db.exec('PRAGMA busy_timeout = 5000');
    this.#db.exec('PRAGMA synchronous = NORMAL');
    this.#migrate();
    this.#prepare();
    this.#ensureSeed();
  }

  close() {
    this.#db.close();
  }

  /** 数据库文件路径（内存库返回 ':memory:'） */
  get path() {
    return this.#db.location?.() ?? ':memory:';
  }

  // =========================================================================
  // 用户
  // =========================================================================

  /**
   * 插入或更新用户。
   * @param {{id:string,name:string,pubkey?:string|null}} u
   */
  upsertUser({ id, name, pubkey = null }) {
    this.#s.upsertUser.run(id, name, pubkey);
    return this.getUser(id);
  }

  /** @returns {object|undefined} */
  getUser(id) {
    return this.#plain(this.#s.getUser.get(id));
  }

  /** @returns {object[]} */
  listUsers() {
    return this.#s.listUsers.all().map((r) => this.#plain(r));
  }

  /** 更新最后在线时间 */
  touchUser(id, at = Date.now()) {
    this.#s.touchUser.run(at, id);
  }

  /**
   * 依据昵称查找用户，找不到则创建。
   * @param {string} name
   * @param {string|null} pubkey
   * @returns {{user: object, created: boolean}}
   */
  findOrCreateUserByName(name, pubkey = null) {
    const found = this.#plain(this.#s.findUserByName.get(name));
    if (found) return { user: found, created: false };

    const id = `u_${Math.random().toString(16).slice(2, 10)}`;
    const user = this.upsertUser({ id, name, pubkey });
    return { user, created: true };
  }

  setBanned(id, banned) {
    this.#s.setBanned.run(banned ? 1 : 0, id);
  }

  // =========================================================================
  // 频道与成员
  // =========================================================================

  /**
   * @param {{id:string,name:string,kind:'channel'|'dm',createdAt?:number}} c
   */
  createChannel({ id, name, kind, createdAt = Date.now() }) {
    this.#s.insertChannel.run(id, name, kind, createdAt);
    return this.getChannel(id);
  }

  /** 幂等创建：已存在则原样返回 */
  ensureChannel({ id, name, kind, createdAt = Date.now() }) {
    const existing = this.getChannel(id);
    if (existing) return existing;
    return this.createChannel({ id, name, kind, createdAt });
  }

  /** @returns {object|undefined} */
  getChannel(id) {
    return this.#plain(this.#s.getChannel.get(id));
  }

  /** @returns {object[]} */
  listChannels() {
    return this.#s.listChannels.all().map((r) => this.#plain(r));
  }

  addMember(channel, user, role = 'member') {
    this.#s.addMember.run(channel, user, role, Date.now());
  }

  removeMember(channel, user) {
    this.#s.removeMember.run(channel, user);
  }

  /** @returns {string[]} */
  listMembers(channel) {
    return this.#s.listMembers.all(channel).map((r) => r.user);
  }

  /** @returns {object[]} 带昵称与在线时间 */
  listMemberDetails(channel) {
    return this.#s.listMemberDetails.all(channel).map((r) => this.#plain(r));
  }

  isMember(channel, user) {
    return Boolean(this.#s.isMember.get(channel, user));
  }

  /** 用户可见的频道列表 */
  listUserChannels(user) {
    return this.#s.listUserChannels.all(user).map((r) => this.#plain(r));
  }

  // =========================================================================
  // 消息
  // =========================================================================

  /**
   * 追加一条消息。同 id 重复调用是幂等的。
   *
   * @param {{id:string, channel:string, sender:string, ts:number,
   *          kind:string, body:object|string, replyTo?:string|null,
   *          via?:string|null}} m
   * @returns {{seq:number, duplicate:boolean, message:object}}
   */
  appendMessage({ id, channel, sender, ts, kind, body, replyTo = null, via = null }) {
    const existing = this.getMessage(id);
    if (existing) {
      return { seq: existing.seq, duplicate: true, message: this.#toEnvelope(existing) };
    }

    const bodyText = typeof body === 'string' ? body : JSON.stringify(body ?? {});
    const viaText = typeof via === 'string' && via ? via : null;

    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const seq = Number(this.#s.insertSeq.run().lastInsertRowid);
      this.#s.insertMessage.run(id, channel, sender, seq, ts, kind, bodyText, replyTo, viaText);
      this.#db.exec('COMMIT');
      return { seq, duplicate: false, message: this.#toEnvelope(this.getMessage(id)) };
    } catch (err) {
      this.#db.exec('ROLLBACK');
      throw err;
    }
  }

  /** @returns {object|undefined} 原始行（body 为 JSON 字符串） */
  getMessage(id) {
    return this.#plain(this.#s.getMessage.get(id));
  }

  /**
   * 插件命名空间的受限建表：仅 CREATE TABLE IF NOT EXISTS。
   * 表名必须以 plugin_ 开头、列名/类型都由内核白名单校验后才可传入。
   */
  ensureTable(name, columnsSql) {
    this.#db.exec(`CREATE TABLE IF NOT EXISTS "${name}" (${columnsSql})`);
  }

  /**
   * 补拉：返回 seq 大于 afterSeq 的消息，按 seq 升序。
   * @returns {{msgs:object[], hasMore:boolean, lastSeq:number}}
   */
  messagesAfter(channel, afterSeq = 0, limit = SYNC_BATCH_LIMIT) {
    // 注意不能用 `Number(limit) || 默认值`：limit 为 0 时会被误当成缺省
    const raw = Number(limit);
    const base = Number.isFinite(raw) ? raw : SYNC_BATCH_LIMIT;
    const cap = Math.min(Math.max(1, base), SYNC_BATCH_MAX);
    const rows = this.#s.messagesAfter.all(channel, afterSeq, cap + 1);

    const hasMore = rows.length > cap;
    const page = (hasMore ? rows.slice(0, cap) : rows).map((r) => this.#toEnvelope(this.#plain(r)));
    const lastSeq = page.length > 0 ? page[page.length - 1].seq : afterSeq;

    return { msgs: page, hasMore, lastSeq };
  }

  /** 全局最大 seq */
  maxSeq() {
    const row = this.#plain(this.#s.maxSeq.get());
    return row?.seq ?? 0;
  }

  /** 某频道最新一条消息（用于会话列表预览） */
  lastMessage(channel) {
    const row = this.#plain(this.#s.lastMessage.get(channel));
    return row ? this.#toEnvelope(row) : undefined;
  }

  // =========================================================================
  // 已读水位
  // =========================================================================

  setCursor(user, channel, seq) {
    this.#s.upsertCursor.run(user, channel, seq);
  }

  getCursor(user, channel) {
    const row = this.#plain(this.#s.getCursor.get(user, channel));
    return row?.last_read_seq ?? 0;
  }

  // =========================================================================
  // 文件
  // =========================================================================

  /**
   * @param {{id:string,name:string,size:number,mime?:string,sha256?:string,owner:string}} f
   */
  addFile({ id, name, size, mime = null, sha256 = null, owner, createdAt = Date.now() }) {
    this.#s.insertFile.run(id, name, size, mime, sha256, owner, createdAt);
    return this.getFile(id);
  }

  getFile(id) {
    return this.#plain(this.#s.getFile.get(id));
  }

  listFilesByOwner(owner) {
    return this.#s.listFilesByOwner.all(owner).map((r) => this.#plain(r));
  }

  removeFile(id) {
    if (!this.getFile(id)) return false;
    this.#s.deleteFile.run(id);
    return true;
  }

  // =========================================================================
  // 内部
  // =========================================================================

  /** 把 null-prototype 行转成普通对象，并把 body 解析为对象 */
  #plain(row) {
    if (!row) return undefined;
    return { ...row };
  }

  /** 数据库行 → 对外信封（chat.recv） */
  #toEnvelope(row) {
    if (!row) return undefined;
    let body;
    try {
      body = JSON.parse(row.body);
    } catch {
      body = { kind: 'text', text: String(row.body) };
    }
    return {
      id: row.id,
      type: MSG.CHAT_RECV,
      ts: row.ts,
      seq: row.seq,
      from: row.sender,
      to: row.channel,
      body,
      ...(row.reply_to ? { reply_to: row.reply_to } : {}),
      ...(row.via ? { via: row.via } : {}),
    };
  }

  #migrate() {
    const row = this.#plain(this.#db.prepare('PRAGMA user_version').get());
    const version = row?.user_version ?? 0;
    if (version >= SCHEMA_VERSION) return;

    this.#db.exec('BEGIN');
    try {
      if (version < 1) {
        this.#db.exec(DDL);
      } else {
        if (version < 2) {
          // 老库升级：补 files 表
          this.#db.exec(`
            CREATE TABLE IF NOT EXISTS files (
              id         TEXT    PRIMARY KEY,
              name       TEXT    NOT NULL,
              size       INTEGER NOT NULL,
              mime       TEXT,
              sha256     TEXT,
              owner      TEXT    NOT NULL,
              created_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_files_owner ON files(owner);
          `);
        }
        if (version < 3) {
          // v3：消息加 via（插件代发标记）
          this.#db.exec('ALTER TABLE messages ADD COLUMN via TEXT');
        }
      }
      this.#db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      this.#db.exec('COMMIT');
    } catch (err) {
      this.#db.exec('ROLLBACK');
      throw err;
    }
  }

  #prepare() {
    const db = this.#db;
    this.#s = {
      upsertUser: db.prepare(`
        INSERT INTO users(id, name, pubkey) VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name = excluded.name,
          pubkey = COALESCE(excluded.pubkey, users.pubkey)
      `),
      getUser: db.prepare('SELECT * FROM users WHERE id = ?'),
      listUsers: db.prepare('SELECT * FROM users ORDER BY name'),
      findUserByName: db.prepare('SELECT * FROM users WHERE name = ? LIMIT 1'),
      touchUser: db.prepare('UPDATE users SET last_seen = ? WHERE id = ?'),
      setBanned: db.prepare('UPDATE users SET banned = ? WHERE id = ?'),

      insertChannel: db.prepare(
        'INSERT INTO channels(id, name, kind, created_at) VALUES (?, ?, ?, ?)',
      ),
      getChannel: db.prepare('SELECT * FROM channels WHERE id = ?'),
      listChannels: db.prepare('SELECT * FROM channels ORDER BY created_at'),

      addMember: db.prepare(
        'INSERT OR IGNORE INTO members(channel, user, role, joined_at) VALUES (?, ?, ?, ?)',
      ),
      removeMember: db.prepare('DELETE FROM members WHERE channel = ? AND user = ?'),
      listMembers: db.prepare('SELECT user FROM members WHERE channel = ? ORDER BY joined_at'),
      listMemberDetails: db.prepare(`
        SELECT m.user AS id, u.name AS name, u.last_seen AS last_seen, m.role AS role
        FROM members m JOIN users u ON u.id = m.user
        WHERE m.channel = ? ORDER BY m.joined_at
      `),
      isMember: db.prepare('SELECT 1 FROM members WHERE channel = ? AND user = ?'),
      listUserChannels: db.prepare(`
        SELECT c.* FROM channels c JOIN members m ON m.channel = c.id
        WHERE m.user = ? ORDER BY c.created_at
      `),

      insertSeq: db.prepare('INSERT INTO seqs DEFAULT VALUES'),
      insertMessage: db.prepare(`
        INSERT INTO messages(id, channel, sender, seq, ts, kind, body, reply_to, via)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      getMessage: db.prepare('SELECT * FROM messages WHERE id = ?'),
      messagesAfter: db.prepare(`
        SELECT * FROM messages WHERE channel = ? AND seq > ?
        ORDER BY seq ASC LIMIT ?
      `),
      maxSeq: db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM messages'),
      lastMessage: db.prepare(
        'SELECT * FROM messages WHERE channel = ? ORDER BY seq DESC LIMIT 1',
      ),

      upsertCursor: db.prepare(`
        INSERT INTO cursors(user, channel, last_read_seq) VALUES (?, ?, ?)
        ON CONFLICT(user, channel) DO UPDATE SET
          last_read_seq = MAX(cursors.last_read_seq, excluded.last_read_seq)
      `),
      getCursor: db.prepare('SELECT * FROM cursors WHERE user = ? AND channel = ?'),

      insertFile: db.prepare(`
        INSERT INTO files(id, name, size, mime, sha256, owner, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `),
      getFile: db.prepare('SELECT * FROM files WHERE id = ?'),
      listFilesByOwner: db.prepare('SELECT * FROM files WHERE owner = ? ORDER BY created_at DESC'),
      deleteFile: db.prepare('DELETE FROM files WHERE id = ?'),
    };
  }

  /** 首次启动确保默认频道存在 */
  #ensureSeed() {
    const ch = this.getChannel(DEFAULT_CHANNEL);
    if (!ch) {
      this.createChannel({ id: DEFAULT_CHANNEL, name: '综合', kind: 'channel' });
    }
  }
}

export { DEFAULT_CHANNEL };

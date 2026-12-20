/**
 * TYChat Hub：TCP 聊天服务端。
 *
 * 职责：
 *  - 管理客户端连接（握手 → 鉴权 → READY）
 *  - 消息落库并扇出（群聊按频道成员，私聊按双方）
 *  - 断点补拉（sync.pull）
 *  - 心跳超时踢人
 *
 * 不含：UDP 发现（discovery.js）、文件传输、TLS。
 */

import net from 'node:net';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  DEAD_TIMEOUT_MS,
  DISCOVERY_PORT,
  ERR,
  MAX_TEXT_LEN,
  MSG,
  PROTOCOL_VERSION,
  DEFAULT_PORT,
  SYNC_BATCH_LIMIT,
} from './constants.js';
import { FrameDecoder, encodeFrame, ProtocolError } from './frame.js';
import { Discovery } from './discovery.js';
import { ServerKernel } from './kernel/index.js';
import {
  dmChannelId,
  isChannelTarget,
  isUserTarget,
  makeEnvelope,
  makeError,
  uuidv7,
  validateEnvelope,
} from './proto.js';
import { Store, DEFAULT_CHANNEL } from './store.js';
import { startAdminConsole } from './admin.js';

const STATE = Object.freeze({
  NEW: 'NEW',
  HELLO: 'HELLO',
  AUTHED: 'AUTHED',
});

const MAX_NAME_LEN = 32;

/**
 * @typedef {object} Client
 * @property {string} id
 * @property {import('node:net').Socket} socket
 * @property {FrameDecoder} decoder
 * @property {string} state
 * @property {string|null} userId
 * @property {string} name
 * @property {string|null} pubkey
 * @property {Set<string>} channels
 * @property {number} lastFrameAt
 * @property {number} connectedAt
 * @property {boolean} closed
 */

export class Hub {
  #server = null;
  #store;
  #invite;
  #serverName;
  #serverId;
  #port;
  #bind;
  #deadTimeoutMs;
  #fileService = null;
  /** @type {any} XPR-Server 内核（可选；未接入时所有事件/管道调用都是空操作） */
  #kernel = null;
  #sweeper = null;
  /** chat.send 串行队列：保证带插件管道的 async 处理不会乱序 */
  #chatQueue = Promise.resolve();
  #log;
  /** 启动时间戳，用于统计运行时长 */
  #startedAt = 0;

  /** 已封禁的 IP（可选持久化到 banFile） */
  #bannedIps = new Set();
  /** userId → { name, ip }，用于按用户名解封 */
  #userIps = new Map();
  #banFile = '';

  /** @type {Set<Client>} */
  #clients = new Set();

  /**
   * @param {object} opts
   * @param {Store} opts.store
   * @param {string} opts.invite 邀请码（不区分大小写）
   * @param {string} [opts.serverName]
   * @param {number} [opts.port] 0 表示随机端口
   * @param {string} [opts.bind] 监听地址，默认 0.0.0.0（所有网卡）
   * @param {number} [opts.deadTimeoutMs]
   * @param {{info:Function,warn:Function,error:Function}} [opts.logger]
   * @param {string} [opts.banFile] 封禁列表持久化路径（空表示只存内存）
   */
  constructor({
    store,
    invite,
    serverName = 'TYChat Hub',
    port = DEFAULT_PORT,
    bind = '0.0.0.0',
    deadTimeoutMs = DEAD_TIMEOUT_MS,
    fileService = null,
    kernel = null,
    logger = console,
    banFile = '',
  } = {}) {
    if (!store) throw new Error('Hub 需要 store');
    if (!invite) throw new Error('Hub 需要 invite');

    this.#store = store;
    this.#invite = String(invite);
    this.#serverName = serverName;
    this.#serverId = `srv_${uuidv7().slice(0, 8)}`;
    this.#port = port;
    this.#bind = bind;
    this.#deadTimeoutMs = deadTimeoutMs;
    this.#fileService = fileService;
    this.#kernel = kernel;
    this.#log = logger;
    this.#banFile = banFile;
    this.#loadBans();
  }

  /** 接入 XPR-Server 内核（供 main() 在 hub 构造后设置） */
  setKernel(kernel) {
    this.#kernel = kernel;
  }

  /**
   * 当前生效的文件服务提供者：
   *   1. 构造参数 fileService（测试注入的覆盖）
   *   2. 内核能力 FileTransfer（正常路径：FileTransferServerTool 插件提供）
   */
  #file() {
    if (this.#fileService) return this.#fileService;
    return this.#kernel?.capability?.('FileTransfer') ?? null;
  }

  get port() {
    return this.#port;
  }

  get serverId() {
    return this.#serverId;
  }

  get serverName() {
    return this.#serverName;
  }

  get invite() {
    return this.#invite;
  }

  get clientCount() {
    return this.#clients.size;
  }

  /** 在线用户数（已鉴权） */
  /** 文件服务端口（未启用时为 0） */
  get filePort() {
    const f = this.#file();
    return f ? f.port : 0;
  }

  /** 单文件大小上限（字节） */
  get maxFileSize() {
    const f = this.#file();
    return f ? f.maxSize : 0;
  }

  get onlineCount() {
    let n = 0;
    for (const c of this.#clients) if (c.state === STATE.AUTHED) n++;
    return n;
  }

  // =========================================================================
  // 管理接口（供控制台命令 / 运维脚本调用）
  // =========================================================================

  /** 更换邀请码：只影响新连接，已登录的不受影响 */
  setInvite(code) {
    const v = String(code ?? '').trim();
    if (!v) throw new Error('邀请码不能为空');
    this.#invite = v.toUpperCase();
    this.#log.info(`[hub] 邀请码已更新为 ${this.#invite}`);
    return this.#invite;
  }

  /** 当前在线用户（按登录顺序） */
  onlineUsers() {
    const out = [];
    for (const c of this.#clients) {
      if (c.state !== STATE.AUTHED || c.closed) continue;
      out.push({
        id: c.userId,
        name: c.name,
        channels: [...c.channels],
        connectedAt: c.connectedAt,
      });
    }
    return out;
  }

  /** 按用户 id / 昵称（支持前缀）查找在线连接 */
  findClients(key) {
    const k = String(key ?? '').trim().toLowerCase();
    if (!k) return [];
    const out = [];
    for (const c of this.#clients) {
      if (c.state !== STATE.AUTHED || c.closed) continue;
      const id = String(c.userId ?? '').toLowerCase();
      const name = String(c.name ?? '').toLowerCase();
      if (id === k || name === k || id.startsWith(k) || name.startsWith(k)) out.push(c);
    }
    return out;
  }

  /**
   * 踢下线。
   * @returns {string[]} 被踢用户的昵称
   */
  kick(key) {
    const list = this.findClients(key);
    const names = [];
    for (const c of list) {
      names.push(c.name);
      this.#log.warn(`[hub] 管理命令断开 ${c.name} (${c.userId})`);
      this.#fail(c, ERR.UNAUTHORIZED, '被管理员断开');
    }
    return names;
  }

  /**
   * 以系统身份往频道发一条消息。
   * @returns {{id:string, seq:number}|null} 频道不存在时返回 null
   */
  systemMessage(channel, text, card = null, decor = null) {
    const ch = String(channel || DEFAULT_CHANNEL);
    if (!this.#store.getChannel(ch)) return null;

    const id = uuidv7();
    const ts = Date.now();
    const hasCard = card && typeof card === 'object' && !Array.isArray(card) && Object.keys(card).length > 0;
    const hasDecor = decor && typeof decor === 'object' && !Array.isArray(decor) && Object.keys(decor).length > 0;
    const body = {
      kind: 'text',
      text: String(text),
      ...(hasCard ? { card } : {}),
      ...(hasDecor ? { decor } : {}),
    };
    const { seq } = this.#store.appendMessage({
      id,
      channel: ch,
      sender: 'system',
      ts,
      kind: 'text',
      body,
    });

    const env = makeEnvelope({
      id,
      type: MSG.CHAT_RECV,
      seq,
      from: 'system',
      to: ch,
      body,
    });
    this.#deliverToChannel(ch, env);
    return { id, seq };
  }

  /**
   * 向指定用户的全部已认证连接发送一条信封（服务端插件 host.sendTo 用）。
   * @param {string} userId
   * @param {object} envelope 协议信封（已由内核校验/规范化）
   * @returns {number} 送达的连接数
   */
  sendToUser(userId, envelope) {
    if (typeof userId !== 'string' || !userId) return 0;
    let n = 0;
    for (const c of this.#clients) {
      if (c.state === STATE.AUTHED && c.userId === userId) {
        if (this.#send(c, envelope)) n++;
      }
    }
    return n;
  }

  /**
   * 向所有已认证连接发送一条信封（服务端插件 host.broadcast 用）。
   * @param {object} envelope
   * @returns {number} 送达的连接数
   */
  broadcast(envelope) {
    let n = 0;
    for (const c of this.#clients) {
      if (c.state === STATE.AUTHED && this.#send(c, envelope)) n++;
    }
    return n;
  }

  /** 频道概览：id、成员数、最新 seq（控制台 channels 命令用） */
  listChannelSummary() {
    return this.#store.listChannels().map((c) => ({
      id: c.id,
      name: c.name ?? c.id,
      members: this.#store.listMembers(c.id).length,
      lastSeq: this.#store.lastMessage(c.id)?.seq ?? 0,
    }));
  }

  /** 生成一个随机邀请码并立即生效 */
  generateInvite() {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let s = '';
    for (let i = 0; i < 6; i++) s += alphabet[Math.floor(Math.random() * alphabet.length)];
    return this.setInvite(s);
  }

  // ---- 封禁 ----

  /** 规范化 IPv4 / IPv6 映射地址 */
  static normalizeIp(ip) {
    const s = String(ip ?? '');
    return s.startsWith('::ffff:') ? s.slice(7) : s;
  }

  /** 某 IP 是否被封禁 */
  isBanned(ip) {
    return this.#bannedIps.has(Hub.normalizeIp(ip));
  }

  /** 当前封禁的 IP 列表（附带识别到的用户名） */
  listBans() {
    const out = [];
    for (const ip of this.#bannedIps) {
      let name = '';
      for (const rec of this.#userIps.values()) {
        if (rec.ip === ip) {
          name = rec.name;
          break;
        }
      }
      out.push({ ip, name });
    }
    return out;
  }

  /**
   * 封禁。key 可以是 IP、在线用户名/用户ID，或曾经登录过的用户名。
   * @returns {{ip:string, kicked:string[], byName:boolean}|null}
   */
  ban(key) {
    const raw = String(key ?? '').trim();
    if (!raw) return null;

    let ip = '';
    let byName = false;
    const kicked = [];

    const online = this.findClients(raw);
    if (online.length > 0) {
      ip = online[0].ip;
      byName = true;
    } else if (this.#looksLikeIp(raw)) {
      ip = Hub.normalizeIp(raw);
    } else {
      for (const rec of this.#userIps.values()) {
        if (rec.name.toLowerCase() === raw.toLowerCase()) {
          ip = rec.ip;
          byName = true;
          break;
        }
      }
    }

    if (!ip) return null;

    this.#bannedIps.add(ip);

    // 把该 IP 上的所有连接踢掉
    for (const c of [...this.#clients]) {
      if (Hub.normalizeIp(c.ip) !== ip) continue;
      if (!kicked.includes(c.name)) kicked.push(c.name);
      this.#fail(c, ERR.FORBIDDEN, '你已被管理员封禁');
    }

    this.#saveBans();
    this.#log.warn(`[hub] 封禁 ${ip}${byName ? `（标识：${raw}）` : ''}`);
    return { ip, kicked, byName };
  }

  /**
   * 解封。key 可以是 IP 或用户名。
   * @returns {{ip:string, removed:boolean}|null}
   */
  unban(key) {
    const raw = String(key ?? '').trim();
    if (!raw) return null;

    let ip = '';
    if (this.#looksLikeIp(raw)) {
      ip = Hub.normalizeIp(raw);
    } else {
      for (const rec of this.#userIps.values()) {
        if (rec.name.toLowerCase() === raw.toLowerCase()) {
          ip = rec.ip;
          break;
        }
      }
    }
    if (!ip) return null;

    const removed = this.#bannedIps.delete(ip);
    this.#saveBans();
    if (removed) this.#log.info(`[hub] 解封 ${ip}`);
    return { ip, removed };
  }

  #looksLikeIp(s) {
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(s) || (/^[0-9a-f:]+$/i.test(s) && s.includes(':'));
  }

  #loadBans() {
    if (!this.#banFile) return;
    try {
      if (!existsSync(this.#banFile)) return;
      const arr = JSON.parse(readFileSync(this.#banFile, 'utf8'));
      if (Array.isArray(arr)) {
        for (const ip of arr) {
          if (typeof ip === 'string' && ip) this.#bannedIps.add(Hub.normalizeIp(ip));
        }
      }
      if (this.#bannedIps.size > 0) {
        this.#log.info(`[hub] 已加载 ${this.#bannedIps.size} 条封禁记录`);
      }
    } catch (err) {
      this.#log.warn(`[hub] 读取封禁列表失败: ${err.message}`);
    }
  }

  #saveBans() {
    if (!this.#banFile) return;
    try {
      writeFileSync(this.#banFile, JSON.stringify([...this.#bannedIps], null, 2), 'utf8');
    } catch (err) {
      this.#log.warn(`[hub] 保存封禁列表失败: ${err.message}`);
    }
  }

  /** 运行统计 */
  stats() {
    const users = this.#store.listUsers();
    const channels = this.#store.listChannels();
    return {
      serverId: this.#serverId,
      serverName: this.#serverName,
      uptimeMs: this.#startedAt ? Date.now() - this.#startedAt : 0,
      clients: this.#clients.size,
      online: this.onlineCount,
      users: users.length,
      channels: channels.length,
      maxSeq: this.#store.maxSeq(),
      invite: this.#invite,
      port: this.#port,
      filePort: this.filePort,
      db: this.#store.path ?? '(unknown)',
    };
  }

  // =========================================================================
  // 生命周期
  // =========================================================================

  /** @returns {Promise<number>} 实际监听端口 */
  async start() {
    if (this.#server) throw new Error('Hub 已经启动');

    this.#server = net.createServer((sock) => this.#accept(sock));
    this.#server.on('error', (err) => this.#log.error(`[hub] server error: ${err.message}`));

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
      this.#server.listen(this.#port, this.#bind);
    });

    this.#port = /** @type {import('node:net').AddressInfo} */ (this.#server.address()).port;
    this.#startedAt = Date.now();

    const sweepMs = Math.max(100, Math.min(Math.floor(this.#deadTimeoutMs / 3), 5000));
    this.#sweeper = setInterval(() => this.#sweep(), sweepMs);
    this.#sweeper.unref?.();

    this.#log.info(`[hub] 监听 ${this.#bind}:${this.#port}  (${this.#serverName}, ${this.#serverId})`);
    this.#kernel?.publish('ServerReady', {
      port: this.#port,
      serverId: this.#serverId,
      name: this.#serverName,
    });
    return this.#port;
  }

  async close() {
    this.#kernel?.publish('ServerStopping', { reason: 'close' });
    if (this.#sweeper) {
      clearInterval(this.#sweeper);
      this.#sweeper = null;
    }
    for (const c of this.#clients) {
      try {
        c.socket.destroy();
      } catch {
        /* ignore */
      }
    }
    this.#clients.clear();

    if (this.#server) {
      const server = this.#server;
      this.#server = null;
      await new Promise((resolve) => server.close(() => resolve()));
    }
  }

  // =========================================================================
  // 连接
  // =========================================================================

  #accept(socket) {
    socket.setNoDelay(true);

    const ip = Hub.normalizeIp(socket.remoteAddress);

    // 封禁检查：收下连接但立刻回错误帧再关闭，避免客户端无限重连
    if (this.isBanned(ip)) {
      this.#log.warn(`[hub] 拒绝已封禁 IP: ${ip}`);
      try {
        socket.write(encodeFrame(makeError(ERR.FORBIDDEN, '该 IP 已被服务器封禁')));
      } catch {
        /* ignore */
      }
      socket.end();
      setTimeout(() => socket.destroy(), 500).unref?.();
      return;
    }

    /** @type {Client} */
    const client = {
      id: uuidv7(),
      socket,
      ip,
      decoder: new FrameDecoder(),
      state: STATE.NEW,
      userId: null,
      name: '匿名',
      pubkey: null,
      fileToken: null,
      channels: new Set(),
      lastFrameAt: Date.now(),
      connectedAt: Date.now(),
      closed: false,
    };

    this.#clients.add(client);
    this.#log.info(`[hub] + ${client.id.slice(0, 8)} from ${socket.remoteAddress}`);

    // 契约事件 ConnOpened：通过封禁检查并纳入客户端表后发布（未鉴权；断开时对 ConnClosed）
    this.#kernel?.publish('ConnOpened', { ip });

    socket.on('data', (chunk) => this.#onData(client, chunk));
    socket.on('error', (err) => this.#drop(client, `socket error: ${err.message}`));
    socket.on('end', () => this.#drop(client, 'peer ended'));
    socket.on('close', () => this.#drop(client, 'closed'));
  }

  #onData(client, chunk) {
    if (client.closed) return;
    client.lastFrameAt = Date.now();

    let frames;
    try {
      frames = client.decoder.push(chunk);
    } catch (err) {
      if (err instanceof ProtocolError) {
        this.#fail(client, err.code, err.message);
      } else {
        this.#log.error('[hub] 解码异常', err);
        this.#fail(client, ERR.SERVER_ERROR, 'internal decode error');
      }
      return;
    }

    for (const env of frames) {
      if (client.closed) break;
      this.#onFrame(client, env);
    }
  }

  #onFrame(client, env) {
    const v = validateEnvelope(env);
    if (!v.ok) {
      this.#fail(client, v.code, v.message);
      return;
    }

    switch (env.type) {
      case MSG.HELLO:
        this.#onHello(client, env);
        return;
      case MSG.AUTH_JOIN:
        this.#onAuthJoin(client, env);
        return;
      case MSG.PING:
        this.#send(client, makeEnvelope({ type: MSG.PONG, body: { time: Date.now() } }));
        return;
      default:
        break;
    }

    if (client.state !== STATE.AUTHED) {
      this.#fail(client, ERR.UNAUTHORIZED, '必须先完成 hello 与 auth.join');
      return;
    }

    switch (env.type) {
      case MSG.CHAT_SEND:
        // 串行处理：管道是 async 的，不能让同一连接的两条消息交错落库
        this.#chatQueue = this.#chatQueue
          .then(() => this.#onChatSend(client, env))
          .catch((err) => {
            this.#log.error('[hub] chat.send 处理异常', err);
            this.#sendError(client, ERR.SERVER_ERROR, '服务端处理失败', env.id);
          });
        break;
      case MSG.SYNC_PULL:
        this.#onSyncPull(client, env);
        break;
      case MSG.READ_MARK:
        this.#onReadMark(client, env);
        break;
      case MSG.TYPING:
        this.#onTyping(client, env);
        break;
      case MSG.WELCOME:
      case MSG.AUTH_OK:
      case MSG.AUTH_ERR:
      case MSG.CHAT_ACK:
      case MSG.CHAT_RECV:
      case MSG.SYNC_CHUNK:
      case MSG.PRESENCE:
      case MSG.PONG:
      case MSG.ERROR:
        // 客户端不应发送这些，静默忽略
        break;
      default:
        // 未知类型：忽略（协议允许）
        break;
    }
  }

  // =========================================================================
  // 握手与鉴权
  // =========================================================================

  #onHello(client, env) {
    if (client.state !== STATE.NEW) {
      this.#fail(client, ERR.BAD_FRAME, '重复的 hello');
      return;
    }

    const ver = Number(env.body?.ver);
    if (ver !== PROTOCOL_VERSION) {
      this.#fail(client, ERR.PROTOCOL_MISMATCH, `协议版本不兼容：客户端 ${ver}，服务端 ${PROTOCOL_VERSION}`);
      return;
    }

    const rawName = typeof env.body?.name === 'string' ? env.body.name.trim() : '';
    client.name = (rawName || '匿名').slice(0, MAX_NAME_LEN);
    client.pubkey = typeof env.body?.pubkey === 'string' ? env.body.pubkey.slice(0, 256) : null;
    client.state = STATE.HELLO;

    this.#send(
      client,
      makeEnvelope({
        type: MSG.WELCOME,
        body: {
          server_id: this.#serverId,
          server_name: this.#serverName,
          server_time: Date.now(),
          protocol: PROTOCOL_VERSION,
          max_seq: this.#store.maxSeq(),
          channels: this.#store.listChannels(),
        },
      }),
    );
  }

  #onAuthJoin(client, env) {
    if (client.state !== STATE.HELLO) {
      this.#fail(client, ERR.UNAUTHORIZED, '必须先发送 hello');
      return;
    }

    const invite = String(env.body?.invite ?? '').trim();
    if (invite.toUpperCase() !== this.#invite.toUpperCase()) {
      this.#log.warn(`[hub] 邀请码错误 from ${client.socket.remoteAddress}`);
      this.#send(
        client,
        makeEnvelope({
          type: MSG.AUTH_ERR,
          body: { code: ERR.BAD_INVITE, message: '邀请码错误', retry_after: 0 },
        }),
      );
      return;
    }

    const { user } = this.#store.findOrCreateUserByName(client.name, client.pubkey);
    if (user.banned) {
      this.#send(
        client,
        makeEnvelope({
          type: MSG.AUTH_ERR,
          body: { code: ERR.UNAUTHORIZED, message: '该用户已被禁用', retry_after: 0 },
        }),
      );
      return;
    }

    this.#store.addMember(DEFAULT_CHANNEL, user.id);
    this.#store.touchUser(user.id);

    client.userId = user.id;
    client.name = user.name;
    client.state = STATE.AUTHED;
    client.channels = new Set(this.#store.listUserChannels(user.id).map((c) => c.id));

    // 记录用户与 IP 的对应关系，封禁/解封时可以按用户名定位
    this.#userIps.set(user.id, { name: user.name, ip: client.ip });

    this.#log.info(`[hub] ✓ ${user.id} (${user.name}) 已登录`);

    // 文件服务令牌：绑定本次连接，断开即失效
    let fileToken = null;
    const fileProvider = this.#file();
    if (fileProvider) {
      fileToken = fileProvider.issueToken(user.id);
      client.fileToken = fileToken;
    }

    this.#send(
      client,
      makeEnvelope({
        type: MSG.AUTH_OK,
        body: {
          user_id: user.id,
          name: user.name,
          max_seq: this.#store.maxSeq(),
          channels: this.#store.listUserChannels(user.id),
          file_port: this.filePort,
          file_token: fileToken,
          max_file_size: this.maxFileSize,
        },
      }),
    );

    this.#broadcastPresence();
    this.#kernel?.publish('UserJoined', { userId: user.id, name: user.name });
  }

  // =========================================================================
  // 聊天
  // =========================================================================

  /**
   * 发布给插件的事件 payload 白名单投影：不把 Store 内部对象直接泄给插件，
   * 只保留对外信封字段（EventBus 还会再做一次克隆隔离）。
   */
  #projectMessage(env) {
    /** @type {Record<string, any>} */
    const out = {};
    for (const key of ['id', 'type', 'ts', 'seq', 'from', 'to', 'reply_to', 'via']) {
      if (env[key] !== undefined) out[key] = env[key];
    }
    if (env.body && typeof env.body === 'object') out.body = env.body;
    return out;
  }

  async #onChatSend(client, env) {
    // 契约事件 ChatMessageInbound：收到 chat.send（字段校验前）。
    // 白名单投影：只带协议帧的 id / from / to / body（客户端输入，不是 store 行）。
    this.#kernel?.publish('ChatMessageInbound', {
      id: env.id,
      from: client.userId,
      to: typeof env.to === 'string' ? env.to : '',
      body: env.body && typeof env.body === 'object' ? env.body : {},
    });

    // via：插件代发标记（可选）。Hub 只校验格式并落库/广播；
    // 真实性由客户端内核保证（ChatSendAsUser 强制填 manifest.id，忽略插件入参）。
    let via = null;
    if (env.via !== undefined) {
      if (typeof env.via !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(env.via)) {
        this.#sendError(client, ERR.BAD_FRAME, 'via 非法（仅允许 1–64 个字母数字 . _ -）', env.id);
        return;
      }
      via = env.via;
    }

    const body = env.body ?? {};
    let kind = typeof body.kind === 'string' ? body.kind : 'text';

    /** @type {{kind:string, text?:string, file?:object}} */
    let storedBody;

    if (kind === 'text') {
      const text = typeof body.text === 'string' ? body.text : '';
      if (text.length === 0) {
        this.#sendError(client, ERR.BAD_FRAME, '消息内容为空', env.id);
        return;
      }
      if (text.length > MAX_TEXT_LEN) {
        this.#sendError(client, ERR.PAYLOAD_TOO_LARGE, `消息超过 ${MAX_TEXT_LEN} 字符`, env.id);
        return;
      }
      storedBody = { kind, text };
      // 客户端（插件经 ChatSendAsUser）可在文本消息上携带只读/交互卡片 card（≤16 KiB 对象）；
      // 交互动作路由到 card.plugin（由客户端内核强制为发送插件 id；Hub 原样落库/转发）。
      const cardVal = body.card;
      if (cardVal !== undefined) {
        if (!cardVal || typeof cardVal !== 'object' || Array.isArray(cardVal)) {
          this.#sendError(client, ERR.BAD_FRAME, 'card 必须是对象', env.id);
          return;
        }
        if (JSON.stringify(cardVal).length > 16384) {
          this.#sendError(client, ERR.PAYLOAD_TOO_LARGE, '卡片超过 16 KiB', env.id);
          return;
        }
        storedBody.card = cardVal;
      }
    } else if (kind === 'file') {
      const f = body.file;
      if (!f || typeof f !== 'object' || typeof f.id !== 'string' || f.id.length === 0) {
        this.#sendError(client, ERR.BAD_FRAME, '文件消息缺少 file.id', env.id);
        return;
      }
      // 文件必须真实存在于本服务器
      const record = this.#store.getFile(f.id);
      if (!record) {
        this.#sendError(client, ERR.NOT_FOUND, `文件不存在: ${f.id}`, env.id);
        return;
      }
      storedBody = {
        kind,
        file: {
          id: record.id,
          name: record.name,
          size: record.size,
          mime: record.mime ?? 'application/octet-stream',
          sha256: record.sha256 ?? '',
        },
      };
    } else {
      this.#sendError(client, ERR.BAD_FRAME, `不支持的消息类型: ${kind}`, env.id);
      return;
    }

    const to = env.to;
    /** @type {string} */
    let channel;
    /** @type {'user'|'channel'} */
    let target;

    if (isChannelTarget(to)) {
      channel = to;
      target = 'channel';
      if (!this.#store.getChannel(channel)) {
        this.#sendError(client, ERR.NOT_FOUND, `频道不存在: ${channel}`, env.id);
        return;
      }
      if (!this.#store.isMember(channel, client.userId)) {
        this.#sendError(client, ERR.NOT_FOUND, `不在频道中: ${channel}`, env.id);
        return;
      }
    } else if (isUserTarget(to)) {
      target = 'user';
      const peer = this.#store.getUser(to);
      if (!peer) {
        this.#sendError(client, ERR.NOT_FOUND, `用户不存在: ${to}`, env.id);
        return;
      }
      if (to === client.userId) {
        this.#sendError(client, ERR.BAD_FRAME, '不能给自己发私聊', env.id);
        return;
      }
      channel = dmChannelId(client.userId, to);
      this.#ensureDm(channel, client.userId, to);
    } else {
      this.#sendError(client, ERR.BAD_FRAME, `非法收件人: ${to}`, env.id);
      return;
    }

    // ---- inbound 管道（S3）：校验通过、落库之前 ----
    // 插件可 pass / drop（回错误、不落库）/ replace（只允许把文本改成合法文本）
    if (this.#kernel) {
      const inbound = await this.#kernel.runPipeline('Inbound', {
        id: env.id,
        from: client.userId,
        to,
        channel,
        target,
        kind,
        body: storedBody,
      });

      if (inbound.action === 'drop') {
        this.#sendError(client, ERR.BAD_FRAME, '消息被插件拦截', env.id);
        return;
      }
      if (inbound.action === 'replace' && inbound.message && typeof inbound.message === 'object') {
        const rb = inbound.message.body;
        if (
          rb &&
          typeof rb === 'object' &&
          typeof rb.text === 'string' &&
          rb.text.length > 0 &&
          rb.text.length <= MAX_TEXT_LEN
        ) {
          storedBody = { kind: 'text', text: rb.text, ...(storedBody.card ? { card: storedBody.card } : {}) };
          kind = 'text';
        }
      }
    }

    let result;
    try {
      result = this.#store.appendMessage({
        id: env.id,
        channel,
        sender: client.userId,
        ts: env.ts,
        kind,
        body: storedBody,
        replyTo: typeof body.reply_to === 'string' ? body.reply_to : null,
        via,
      });
    } catch (err) {
      this.#log.error('[hub] 写入消息失败', err);
      this.#sendError(client, ERR.SERVER_ERROR, '服务端写入失败', env.id);
      return;
    }

    this.#kernel?.publish('ChatMessageStored', this.#projectMessage(result.message));

    // 先 ack，保证发送方拿到权威 seq
    this.#send(
      client,
      makeEnvelope({
        type: MSG.CHAT_ACK,
        body: { id: env.id, seq: result.seq },
      }),
    );

    // ---- outbound 管道（S3）：落库之后、扇出之前 ----
    let out = result.message;
    if (this.#kernel) {
      const outbound = await this.#kernel.runPipeline('Outbound', out);
      if (outbound.action === 'drop') {
        return; // 已 ack、已落库，只是不扇出
      }
      if (outbound.action === 'replace' && outbound.message && typeof outbound.message === 'object') {
        const rb = outbound.message.body;
        // 只接受文本改写，并与 inbound 一样做长度/类型校验，防止插件塞入非法内容
        if (
          out.body?.kind === 'text' &&
          rb &&
          typeof rb === 'object' &&
          typeof rb.text === 'string' &&
          rb.text.length > 0 &&
          rb.text.length <= MAX_TEXT_LEN
        ) {
          out = { ...out, body: { kind: 'text', text: rb.text } };
        }
      }
    }

    this.#kernel?.publish('ChatMessageBroadcast', this.#projectMessage(out));

    // 再扇出（含发送者，客户端按 id 去重）
    if (target === 'user') {
      const peerId = to;
      for (const c of this.#clients) {
        if (c.state !== STATE.AUTHED || c.closed) continue;
        if (c.userId === client.userId || c.userId === peerId) this.#send(c, out);
      }
    } else {
      this.#deliverToChannel(channel, out);
    }
  }

  #onSyncPull(client, env) {
    const body = env.body ?? {};
    const channel = typeof body.channel === 'string' ? body.channel : '';
    const afterSeq = Number.isSafeInteger(body.after_seq) ? Math.max(0, body.after_seq) : 0;
    const limit = Number.isSafeInteger(body.limit) ? body.limit : SYNC_BATCH_LIMIT;

    if (!channel) {
      this.#sendError(client, ERR.BAD_FRAME, 'sync.pull 缺少 channel', env.id);
      return;
    }
    if (!this.#store.getChannel(channel) || !this.#store.isMember(channel, client.userId)) {
      this.#sendError(client, ERR.NOT_FOUND, `频道不可读: ${channel}`, env.id);
      return;
    }

    const { msgs, hasMore, lastSeq } = this.#store.messagesAfter(channel, afterSeq, limit);
    this.#send(
      client,
      makeEnvelope({
        type: MSG.SYNC_CHUNK,
        body: { channel, msgs, has_more: hasMore, last_seq: lastSeq },
      }),
    );
  }

  #onReadMark(client, env) {
    const body = env.body ?? {};
    const channel = typeof body.channel === 'string' ? body.channel : '';
    const seq = Number.isSafeInteger(body.seq) ? body.seq : 0;
    if (!channel) return;
    this.#store.setCursor(client.userId, channel, seq);
  }

  #onTyping(client, env) {
    const body = env.body ?? {};
    const channel = typeof body.channel === 'string' ? body.channel : '';
    if (!channel || !this.#store.isMember(channel, client.userId)) return;

    const out = makeEnvelope({
      type: MSG.TYPING,
      from: client.userId,
      to: channel,
      body: { channel, user: client.userId },
    });
    for (const c of this.#clients) {
      if (c.state !== STATE.AUTHED || c.closed) continue;
      if (c.userId === client.userId) continue;
      if (c.channels.has(channel)) this.#send(c, out);
    }
  }

  // =========================================================================
  // 私聊频道
  // =========================================================================

  #ensureDm(channelId, a, b) {
    let ch = this.#store.getChannel(channelId);
    if (!ch) {
      ch = this.#store.createChannel({ id: channelId, name: '私聊', kind: 'dm' });
      this.#store.addMember(channelId, a);
      this.#store.addMember(channelId, b);
      this.#log.info(`[hub] 创建私聊频道 ${channelId}`);
    }
    for (const c of this.#clients) {
      if (c.userId === a || c.userId === b) c.channels.add(channelId);
    }
    return ch;
  }

  // =========================================================================
  // 广播
  // =========================================================================

  #deliverToChannel(channel, env) {
    for (const c of this.#clients) {
      if (c.state !== STATE.AUTHED || c.closed) continue;
      if (c.channels.has(channel)) this.#send(c, env);
    }
  }

  #broadcastPresence() {
    /** @type {{id:string,name:string,online:boolean}[]} */
    const users = [];
    for (const c of this.#clients) {
      if (c.state === STATE.AUTHED && !c.closed) {
        users.push({ id: c.userId, name: c.name, online: true });
      }
    }
    const env = makeEnvelope({ type: MSG.PRESENCE, body: { users } });
    for (const c of this.#clients) {
      if (c.state === STATE.AUTHED && !c.closed) this.#send(c, env);
    }
    this.#kernel?.publish('PresenceChanged', { users });
  }

  // =========================================================================
  // 心跳
  // =========================================================================

  #sweep() {
    const now = Date.now();
    for (const c of [...this.#clients]) {
      if (c.closed) continue;
      if (now - c.lastFrameAt > this.#deadTimeoutMs) {
        this.#log.warn(`[hub] 心跳超时: ${c.userId ?? c.id.slice(0, 8)}`);
        this.#fail(c, ERR.SERVER_ERROR, 'heartbeat timeout');
      }
    }
  }

  // =========================================================================
  // 发送与关闭
  // =========================================================================

  /** @returns {boolean} 是否写出成功 */
  #send(client, env) {
    if (client.closed || !client.socket.writable) return false;
    try {
      client.socket.write(encodeFrame(env));
      return true;
    } catch (err) {
      this.#log.error(`[hub] 写出失败: ${err.message}`);
      return false;
    }
  }

  #sendError(client, code, message, ref = null) {
    this.#send(client, makeError(code, message, ref));
  }

  /** 发错误帧并关闭连接 */
  #fail(client, code, message) {
    if (client.closed) return;
    this.#send(client, makeError(code, message));
    this.#closeClient(client, `fail:${code}`);
  }

  #drop(client, reason) {
    if (client.closed) return;
    this.#closeClient(client, reason);
  }

  #closeClient(client, reason) {
    if (client.closed) return;
    client.closed = true;
    this.#clients.delete(client);

    try {
      client.socket.end();
    } catch {
      /* ignore */
    }
    const t = setTimeout(() => {
      try {
        client.socket.destroy();
      } catch {
        /* ignore */
      }
    }, 100);
    t.unref?.();

    const fileProvider = this.#file();
    if (client.fileToken && fileProvider) {
      fileProvider.revokeToken(client.fileToken);
      client.fileToken = null;
    }

    if (client.userId) {
      this.#log.info(`[hub] - ${client.userId} (${reason})`);
      this.#kernel?.publish('ConnClosed', { userId: client.userId });
      this.#kernel?.publish('UserLeft', { userId: client.userId });
      this.#broadcastPresence();
    } else {
      this.#log.info(`[hub] - ${client.id.slice(0, 8)} (${reason})`);
      this.#kernel?.publish('ConnClosed', {});
    }
  }
}

// ===========================================================================
// CLI 入口
// ===========================================================================

function parseArgs(argv) {
  /** @type {Record<string,string>} */
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      out[key] = next;
      i++;
    } else {
      out[key] = 'true';
    }
  }
  return out;
}

function randomInvite() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 6; i++) s += alphabet[Math.floor(Math.random() * alphabet.length)];
  return s;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const port = Number(args.port ?? process.env.TYCHAT_PORT ?? DEFAULT_PORT);
  const bind = args.bind ?? process.env.TYCHAT_BIND ?? '0.0.0.0';
  const dbPath = args.db ?? process.env.TYCHAT_DB ?? 'tychat.db';
  const invite = (args.invite ?? process.env.TYCHAT_INVITE ?? randomInvite()).toUpperCase();
  const name = args.name ?? process.env.TYCHAT_SERVER_NAME ?? 'TYChat Hub';

  // --private：不响应 UDP 广播发现，只能通过 IP 直连进入
  const isPrivate =
    String(args.private ?? process.env.TYCHAT_PRIVATE ?? '').toLowerCase() === 'true' ||
    String(args.private ?? process.env.TYCHAT_PRIVATE ?? '') === '1';

  const store = new Store(dbPath);

  const hub = new Hub({
    store,
    invite,
    serverName: name,
    port,
    bind,
    banFile: join(dirname(dbPath), 'bans.json'),
  });

  // XPR-Server 插件：目录在 Hub 安装目录下（server/ 的上一级 / ServerExPlugin）
  const hubDir = dirname(dirname(fileURLToPath(import.meta.url)));
  const kernel = new ServerKernel({
    hubDir,
    hub,
    store,
    dataDir: dirname(dbPath),
    logger: console,
  });
  hub.setKernel(kernel);

  const pluginCount = await kernel.scan();
  if (pluginCount > 0) {
    const results = await kernel.activateAll();
    const failed = results.filter((r) => !r.ok);
    console.log(
      `  插件     : ${pluginCount} 个` +
        (failed.length ? `（${failed.length} 个未启用：${failed.map((r) => r.id).join(', ')}）` : ''),
    );
    const untrusted = failed
      .filter((r) => /未被信任|重新确认信任/.test(kernel.find(r.id)?.error ?? ''))
      .map((r) => r.id);
    if (untrusted.length > 0) {
      console.log(`  需要信任 : ${untrusted.join(', ')}（在控制台执行 trust <插件id> 后重启即可启用）`);
    }
  } else {
    console.log('  插件     : 无（ServerExPlugin 为空或不存在）');
  }

  await hub.start();

  // 文件服务由 FileTransferServerTool 插件提供（FileTransfer 能力）；未信任/未启用时跳过
  const httpPort = Number(args.httpPort ?? hub.port + 1);
  const fileProvider = kernel.capability('FileTransfer');
  if (fileProvider) {
    await fileProvider.start(httpPort, {
      maxSize: Number(args.maxFileSize ?? 200 * 1024 * 1024),
    });
  }

  /** @type {Discovery|null} */
  let discovery = null;
  if (!isPrivate) {
    discovery = new Discovery({
      port: Number(args.discoveryPort ?? process.env.TYCHAT_DISCOVERY_PORT ?? DISCOVERY_PORT),
      getInfo: () => ({
        id: hub.serverId,
        port: hub.port,
        name: hub.serverName,
        users: hub.onlineCount,
        ver: '0.1.0',
        proto: PROTOCOL_VERSION,
      }),
    });
    await discovery.start();
  }

  const line = '='.repeat(56);
  console.log(line);
  console.log(`  TYChat Hub  ·  ${name}`);
  console.log(line);
  console.log(`  监听地址 : ${bind}:${hub.port}`);
  const fp = kernel.capability('FileTransfer');
  console.log(
    fp && fp.port > 0
      ? `  文件服务 : HTTP ${fp.port}（上限 ${Math.round(fp.maxSize / 1024 / 1024)} MB）`
      : '  文件服务 : 未启用（需要信任并启用 FileTransferServerTool 插件）',
  );
  console.log(
    discovery
      ? `  发现服务 : 开启（UDP ${discovery.port}，同网段可自动搜到）`
      : '  发现服务 : 已关闭（私有模式，只能 IP 直连）',
  );
  console.log(`  邀请码   : ${invite}`);
  console.log(`  数据库   : ${dbPath}`);
  console.log(`  历史消息 : ${store.maxSeq()} 条`);
  console.log(line);
  if (!discovery) {
    console.log('  私有模式：客户端「自动发现」搜不到本服务器，');
    console.log('            请让对方在登录面板手动填写上面的 IP 与端口。');
    console.log('');
  }
  console.log('  输入 help 查看管理命令，Ctrl+C 停止');
  console.log('');

  let closing = false;
  const shutdown = async (sig) => {
    if (closing) return;
    closing = true;
    console.log(`\n收到 ${sig}，正在关闭 ...`);

    // 先广播 server.stopping 并让事件队列派发完，再停插件；
    // 否则 stopAll 会先撤销订阅，插件永远收不到停止通知。
    kernel.publish('ServerStopping', { reason: sig });
    await new Promise((resolve) => setImmediate(resolve));

    await kernel.stopAll();
    if (discovery) await discovery.stop();
    await hub.close();
    store.close();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  // 交互式控制台：status / online / kick / msg / stop 等
  startAdminConsole(hub, { onStop: () => shutdown('stop'), kernel });
}

const isCli = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isCli) {
  main().catch((err) => {
    console.error('启动失败:', err);
    process.exit(1);
  });
}

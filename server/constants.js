/**
 * 协议常量。
 *
 * 这里的数值必须与 shared/protocol.md 第 8 节保持一致；
 * 客户端（Qt）侧在 client/src/core/Protocol.h 中有一份镜像。
 */

export const PROTOCOL_VERSION = 1;

export const DEFAULT_PORT = 8418;
export const DISCOVERY_PORT = 47811;

/** 单帧负载上限 1 MiB */
export const MAX_FRAME_SIZE = 1 << 20;

/** 心跳与死链判定 */
export const PING_INTERVAL_MS = 15_000;
export const DEAD_TIMEOUT_MS = 45_000;

/** 同步补拉批量 */
export const SYNC_BATCH_LIMIT = 100;
export const SYNC_BATCH_MAX = 500;

/** 发现协议等待窗口 */
export const DISCOVERY_WAIT_MS = 1_500;

/** 单条文本消息最大字符数 */
export const MAX_TEXT_LEN = 8_000;

/** 客户端重连退避（毫秒） */
export const RECONNECT_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000];

/** 断线重连恢复令牌有效期 */
export const RESUME_TOKEN_TTL_MS = 10 * 60 * 1000;

/** 错误码，与协议文档 3.6 节一致 */
export const ERR = Object.freeze({
  PROTOCOL_MISMATCH: 1001,
  BAD_FRAME: 1002,
  UNAUTHORIZED: 1003,
  BAD_INVITE: 1004,
  RATE_LIMITED: 1005,
  NOT_FOUND: 1006,
  PAYLOAD_TOO_LARGE: 1007,
  NAME_TAKEN: 1008,
  SERVER_ERROR: 1009,
  FORBIDDEN: 1010,
});

/** 这些错误码发出后服务端必须断开连接 */
export const FATAL_ERRORS = new Set([
  ERR.PROTOCOL_MISMATCH,
  ERR.BAD_FRAME,
  ERR.UNAUTHORIZED,
  ERR.PAYLOAD_TOO_LARGE,
]);

/** 消息类型全集 */
export const MSG = Object.freeze({
  HELLO: 'hello',
  WELCOME: 'welcome',
  AUTH_JOIN: 'auth.join',
  AUTH_OK: 'auth.ok',
  AUTH_ERR: 'auth.err',
  CHAT_SEND: 'chat.send',
  CHAT_ACK: 'chat.ack',
  CHAT_RECV: 'chat.recv',
  SYNC_PULL: 'sync.pull',
  SYNC_CHUNK: 'sync.chunk',
  PRESENCE: 'presence',
  TYPING: 'typing',
  READ_MARK: 'read.mark',
  PING: 'ping',
  PONG: 'pong',
  ERROR: 'error',
});

export const KNOWN_TYPES = new Set(Object.values(MSG));

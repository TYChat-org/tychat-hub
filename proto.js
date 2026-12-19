/**
 * 协议信封：构造、校验、ID 生成。
 *
 * 信封结构见 shared/protocol.md 第 2 节。
 */

import { randomBytes } from 'node:crypto';
import { KNOWN_TYPES, ERR, MSG } from './constants.js';

/** 频道 ID 形如 `#general` */
export const CHANNEL_PREFIX = '#';
/** 用户 ID 形如 `u_4f2a1b9c` */
export const USER_PREFIX = 'u_';
/** 私聊对端以此前缀作为频道 ID */
export const DM_PREFIX = 'dm:';

/**
 * 生成 UUIDv7：前 48 位为毫秒时间戳，其余随机。
 * 时间有序，便于调试时按时间排序，也利于将来做数据库索引。
 * @returns {string} 形如 `018f3c2a-7b45-7c9e-8a1b-2d3e4f5a6b7c`
 */
export function uuidv7() {
  const ms = Date.now();
  const b = randomBytes(16);

  b[0] = (ms / 2 ** 40) & 0xff;
  b[1] = (ms / 2 ** 32) & 0xff;
  b[2] = (ms / 2 ** 24) & 0xff;
  b[3] = (ms / 2 ** 16) & 0xff;
  b[4] = (ms / 2 ** 8) & 0xff;
  b[5] = ms & 0xff;

  b[6] = (b[6] & 0x0f) | 0x70; // version 7
  b[8] = (b[8] & 0x3f) | 0x80; // variant RFC 4122

  const hex = b.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * 构造一个信封。
 * @param {object} p
 * @param {string} p.type
 * @param {string} [p.from]
 * @param {string} [p.to]
 * @param {object} [p.body]
 * @param {number} [p.seq]
 * @param {number} [p.ts]
 * @param {string} [p.id]
 * @param {string|null} [p.replyTo]
 * @returns {object}
 */
export function makeEnvelope({
  type,
  from = '',
  to = '',
  body = {},
  seq = 0,
  ts = Date.now(),
  id = uuidv7(),
  replyTo = null,
  via = '',
} = {}) {
  return {
    id,
    type,
    ts,
    seq,
    from,
    to,
    body,
    ...(replyTo ? { reply_to: replyTo } : {}),
    ...(via ? { via } : {}),
  };
}

/** 构造错误帧 */
export function makeError(code, message, ref = null, extra = {}) {
  return makeEnvelope({
    type: MSG.ERROR,
    body: { code, message, ...(ref ? { ref } : {}), ...extra },
  });
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * 校验信封结构。
 * @param {unknown} obj
 * @returns {{ok: true} | {ok: false, code: number, message: string}}
 */
export function validateEnvelope(obj) {
  if (!isPlainObject(obj)) {
    return { ok: false, code: ERR.BAD_FRAME, message: 'envelope is not an object' };
  }

  const { id, type, ts, seq, from, to, body } = /** @type {any} */ (obj);

  if (typeof type !== 'string' || !KNOWN_TYPES.has(type)) {
    return { ok: false, code: ERR.BAD_FRAME, message: `unknown message type: ${String(type)}` };
  }
  if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
    return { ok: false, code: ERR.BAD_FRAME, message: 'id must be a non-empty string (<=128)' };
  }
  if (!Number.isSafeInteger(seq) || seq < 0) {
    return { ok: false, code: ERR.BAD_FRAME, message: 'seq must be a non-negative integer' };
  }
  if (!Number.isSafeInteger(ts) || ts <= 0) {
    return { ok: false, code: ERR.BAD_FRAME, message: 'ts must be a positive integer' };
  }
  if (typeof from !== 'string' || typeof to !== 'string') {
    return { ok: false, code: ERR.BAD_FRAME, message: 'from/to must be strings' };
  }
  if (!isPlainObject(body)) {
    return { ok: false, code: ERR.BAD_FRAME, message: 'body must be an object' };
  }
  const via = /** @type {any} */ (obj).via;
  if (via !== undefined && typeof via !== 'string') {
    return { ok: false, code: ERR.BAD_FRAME, message: 'via must be a string' };
  }

  return { ok: true };
}

/** `to` 是否为频道目标 */
export function isChannelTarget(to) {
  return typeof to === 'string' && to.startsWith(CHANNEL_PREFIX);
}

/** `to` 是否为用户目标 */
export function isUserTarget(to) {
  return typeof to === 'string' && to.startsWith(USER_PREFIX);
}

/**
 * 为两个用户合成稳定的私聊频道 ID（与顺序无关）。
 * @param {string} a
 * @param {string} b
 * @returns {string}
 */
export function dmChannelId(a, b) {
  const [x, y] = a < b ? [a, b] : [b, a];
  return `${DM_PREFIX}${x}:${y}`;
}

/** 从私聊频道 ID 解析出两个用户 */
export function parseDmChannel(id) {
  if (!id.startsWith(DM_PREFIX)) return null;
  const rest = id.slice(DM_PREFIX.length);
  const idx = rest.indexOf(':');
  if (idx <= 0) return null;
  return [rest.slice(0, idx), rest.slice(idx + 1)];
}

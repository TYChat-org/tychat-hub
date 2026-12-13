import test from 'node:test';
import assert from 'node:assert/strict';

import {
  uuidv7,
  makeEnvelope,
  makeError,
  validateEnvelope,
  isChannelTarget,
  isUserTarget,
  dmChannelId,
  parseDmChannel,
} from '../proto.js';
import { ERR, MSG } from '../constants.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test('uuidv7 格式正确（版本位为 7、变体位正确）', () => {
  for (let i = 0; i < 200; i++) {
    assert.match(uuidv7(), UUID_RE);
  }
});

test('uuidv7 不重复', () => {
  const set = new Set();
  for (let i = 0; i < 5000; i++) set.add(uuidv7());
  assert.equal(set.size, 5000);
});

test('uuidv7 前缀时间戳单调不减', () => {
  const a = uuidv7();
  const b = uuidv7();
  // 前 48 位是毫秒时间戳，同一毫秒内可能相等，但不应减少
  assert.ok(a.slice(0, 13) <= b.slice(0, 13));
});

test('makeEnvelope 生成完整结构', () => {
  const env = makeEnvelope({
    type: MSG.PING,
    from: 'u_a',
    to: '#general',
    body: { x: 1 },
    seq: 12,
    ts: 1000,
    id: 'fixed-id',
  });
  assert.equal(env.type, 'ping');
  assert.equal(env.id, 'fixed-id');
  assert.equal(env.seq, 12);
  assert.equal(env.ts, 1000);
  assert.equal(env.from, 'u_a');
  assert.equal(env.to, '#general');
  assert.deepEqual(env.body, { x: 1 });
  assert.equal('reply_to' in env, false);
});

test('makeEnvelope 带 replyTo 时写入 reply_to', () => {
  const env = makeEnvelope({ type: MSG.CHAT_SEND, replyTo: 'orig-1' });
  assert.equal(env.reply_to, 'orig-1');
});

test('makeError 生成错误信封', () => {
  const env = makeError(ERR.BAD_INVITE, '邀请码错误', 'ref-1');
  assert.equal(env.type, MSG.ERROR);
  assert.equal(env.body.code, ERR.BAD_INVITE);
  assert.equal(env.body.message, '邀请码错误');
  assert.equal(env.body.ref, 'ref-1');
});

test('validateEnvelope 接受合法信封', () => {
  const env = makeEnvelope({ type: MSG.HELLO, from: '', to: '', body: { ver: 1 } });
  assert.deepEqual(validateEnvelope(env), { ok: true });
});

test('validateEnvelope 拒绝未知类型', () => {
  const r = validateEnvelope({ id: 'a', type: 'nope', ts: 1, seq: 0, from: '', to: '', body: {} });
  assert.equal(r.ok, false);
  assert.equal(r.code, ERR.BAD_FRAME);
});

test('validateEnvelope 拒绝空 id', () => {
  const r = validateEnvelope({ id: '', type: MSG.PING, ts: 1, seq: 0, from: '', to: '', body: {} });
  assert.equal(r.ok, false);
});

test('validateEnvelope 拒绝负数 seq', () => {
  const r = validateEnvelope({ id: 'a', type: MSG.PING, ts: 1, seq: -1, from: '', to: '', body: {} });
  assert.equal(r.ok, false);
});

test('validateEnvelope 拒绝非整数 ts', () => {
  const r = validateEnvelope({ id: 'a', type: MSG.PING, ts: 1.5, seq: 0, from: '', to: '', body: {} });
  assert.equal(r.ok, false);
});

test('validateEnvelope 拒绝数组 body', () => {
  const r = validateEnvelope({ id: 'a', type: MSG.PING, ts: 1, seq: 0, from: '', to: '', body: [] });
  assert.equal(r.ok, false);
});

test('validateEnvelope 拒绝非对象输入', () => {
  assert.equal(validateEnvelope(null).ok, false);
  assert.equal(validateEnvelope('x').ok, false);
  assert.equal(validateEnvelope([]).ok, false);
});

test('目标类型判断', () => {
  assert.equal(isChannelTarget('#general'), true);
  assert.equal(isChannelTarget('u_abc'), false);
  assert.equal(isUserTarget('u_abc'), true);
  assert.equal(isUserTarget('#general'), false);
  assert.equal(isChannelTarget(''), false);
});

test('dmChannelId 与顺序无关', () => {
  assert.equal(dmChannelId('u_a', 'u_b'), dmChannelId('u_b', 'u_a'));
  assert.equal(dmChannelId('u_a', 'u_b'), 'dm:u_a:u_b');
});

test('parseDmChannel 还原两个用户', () => {
  assert.deepEqual(parseDmChannel('dm:u_a:u_b'), ['u_a', 'u_b']);
  assert.equal(parseDmChannel('#general'), null);
  assert.equal(parseDmChannel('dm:bad'), null);
});

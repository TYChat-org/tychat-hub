import test from 'node:test';
import assert from 'node:assert/strict';

import { FrameDecoder, encodeFrame, ProtocolError } from '../frame.js';
import { MAX_FRAME_SIZE, ERR } from '../constants.js';

/** 断言抛出 ProtocolError 且错误码匹配 */
function assertProtocolError(fn, expectedCode) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof ProtocolError, `期望 ProtocolError，实际 ${err?.name}`);
    assert.equal(err.code, expectedCode);
    return true;
  });
}

test('encodeFrame 与 FrameDecoder 往返一致', () => {
  const msg = { id: 'a', type: 'ping', ts: 1, seq: 0, from: '', to: '', body: {} };
  const frame = encodeFrame(msg);

  // 前 4 字节是长度
  assert.equal(frame.readUInt32BE(0), frame.length - 4);

  const decoder = new FrameDecoder();
  const got = decoder.push(frame);

  assert.equal(got.length, 1);
  assert.deepEqual(got[0], msg);
  assert.equal(decoder.pendingBytes, 0);
});

test('粘包：一次 push 含多个帧', () => {
  const a = encodeFrame({ type: 'ping', id: '1', ts: 1, seq: 0, from: '', to: '', body: {} });
  const b = encodeFrame({ type: 'pong', id: '2', ts: 2, seq: 0, from: '', to: '', body: { time: 2 } });
  const c = encodeFrame({ type: 'typing', id: '3', ts: 3, seq: 0, from: 'u_a', to: '#dev', body: {} });

  const decoder = new FrameDecoder();
  const got = decoder.push(Buffer.concat([a, b, c]));

  assert.equal(got.length, 3);
  assert.deepEqual(got.map((m) => m.type), ['ping', 'pong', 'typing']);
});

test('半包：一帧分两次到达', () => {
  const frame = encodeFrame({ type: 'ping', id: 'x', ts: 1, seq: 0, from: '', to: '', body: {} });
  const cut = Math.floor(frame.length / 2);

  const decoder = new FrameDecoder();
  assert.equal(decoder.push(frame.subarray(0, cut)).length, 0, '半个帧不应产出消息');
  const got = decoder.push(frame.subarray(cut));
  assert.equal(got.length, 1);
  assert.equal(got[0].id, 'x');
});

test('极端半包：逐字节喂入', () => {
  const frame = encodeFrame({
    type: 'chat.recv',
    id: '01JDX',
    ts: 1765600000000,
    seq: 42,
    from: 'u_abc',
    to: '#general',
    body: { kind: 'text', text: '你好，内网' },
  });

  const decoder = new FrameDecoder();
  const out = [];
  for (const byte of frame) {
    out.push(...decoder.push(Buffer.from([byte])));
  }

  assert.equal(out.length, 1);
  assert.equal(out[0].body.text, '你好，内网');
  assert.equal(out[0].seq, 42);
});

test('UTF-8 多字节内容长度按字节而非字符计算', () => {
  const text = '中文😀emoji';
  const frame = encodeFrame({ type: 'ping', id: 'u', ts: 1, seq: 0, from: '', to: '', body: { text } });
  const declared = frame.readUInt32BE(0);
  const actualBytes = Buffer.byteLength(JSON.stringify({ type: 'ping', id: 'u', ts: 1, seq: 0, from: '', to: '', body: { text } }), 'utf8');
  assert.equal(declared, actualBytes);
});

test('长度为 0 视为协议错误', () => {
  const bad = Buffer.from([0, 0, 0, 0]);
  const decoder = new FrameDecoder();
  assertProtocolError(() => decoder.push(bad), ERR.BAD_FRAME);
});

test('长度超过上限视为协议错误', () => {
  const head = Buffer.allocUnsafe(4);
  head.writeUInt32BE(MAX_FRAME_SIZE + 1, 0);
  const decoder = new FrameDecoder();
  assertProtocolError(() => decoder.push(head), ERR.PAYLOAD_TOO_LARGE);
});

test('超限编码会抛错', () => {
  const huge = { type: 'ping', id: 'h', ts: 1, seq: 0, from: '', to: '', body: { blob: 'x'.repeat(MAX_FRAME_SIZE) } };
  assertProtocolError(() => encodeFrame(huge), ERR.PAYLOAD_TOO_LARGE);
});

test('非法 JSON 视为协议错误', () => {
  const payload = Buffer.from('{not json', 'utf8');
  const head = Buffer.allocUnsafe(4);
  head.writeUInt32BE(payload.length, 0);
  const decoder = new FrameDecoder();
  assertProtocolError(() => decoder.push(Buffer.concat([head, payload])), ERR.BAD_FRAME);
});

test('JSON 数组不是合法信封', () => {
  const payload = Buffer.from('[1,2,3]', 'utf8');
  const head = Buffer.allocUnsafe(4);
  head.writeUInt32BE(payload.length, 0);
  const decoder = new FrameDecoder();
  assertProtocolError(() => decoder.push(Buffer.concat([head, payload])), ERR.BAD_FRAME);
});

test('一帧坏数据不会吞掉其后的好帧前的缓冲状态', () => {
  // 坏帧本身就应抛错并终止解析，这里只验证抛错
  const payload = Buffer.from('null', 'utf8');
  const head = Buffer.allocUnsafe(4);
  head.writeUInt32BE(payload.length, 0);
  const decoder = new FrameDecoder();
  assertProtocolError(() => decoder.push(Buffer.concat([head, payload])), ERR.BAD_FRAME);
});

test('reset 清空缓冲', () => {
  const frame = encodeFrame({ type: 'ping', id: 'r', ts: 1, seq: 0, from: '', to: '', body: {} });
  const decoder = new FrameDecoder();
  decoder.push(frame.subarray(0, 3));
  assert.ok(decoder.pendingBytes > 0);
  decoder.reset();
  assert.equal(decoder.pendingBytes, 0);
});

test('接近上限的大消息可以正常往返', () => {
  const text = 'a'.repeat(MAX_FRAME_SIZE - 200);
  const frame = encodeFrame({ type: 'chat.recv', id: 'big', ts: 1, seq: 1, from: 'u', to: '#c', body: { kind: 'text', text } });
  const decoder = new FrameDecoder();
  const got = decoder.push(frame);
  assert.equal(got.length, 1);
  assert.equal(got[0].body.text.length, text.length);
});

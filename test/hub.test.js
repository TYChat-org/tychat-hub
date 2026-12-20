import test from 'node:test';
import assert from 'node:assert/strict';

import { Hub } from '../hub.js';
import { Store, DEFAULT_CHANNEL } from '../store.js';
import { TestClient } from './helpers/test-client.js';
import { ERR } from '../constants.js';

const silent = { info() {}, warn() {}, error() {} };
const INVITE = 'TEST123';

/**
 * 起一个随机端口的 Hub。
 * @param {object} [overrides]
 */
async function startHub(overrides = {}) {
  const store = new Store(':memory:');
  const hub = new Hub({ store, invite: INVITE, port: 0, logger: silent, ...overrides });
  await hub.start();
  return { store, hub };
}

async function stop({ hub, store }) {
  await hub.close();
  store.close();
}

// ---------------------------------------------------------------------------
// 握手
// ---------------------------------------------------------------------------

test('hello 后返回 welcome', async () => {
  const ctx = await startHub();
  const c = new TestClient(ctx.hub.port);
  try {
    c.hello('张三');
    const w = await c.waitFor('welcome');

    assert.equal(w.body.protocol, 1);
    assert.ok(w.body.server_id.startsWith('srv_'));
    assert.equal(typeof w.body.server_time, 'number');
    assert.ok(Array.isArray(w.body.channels));
    assert.ok(w.body.channels.some((ch) => ch.id === DEFAULT_CHANNEL));
    assert.equal(w.body.max_seq, 0);
  } finally {
    c.destroy();
    await stop(ctx);
  }
});

test('协议版本不匹配返回 1001 并断开', async () => {
  const ctx = await startHub();
  const c = new TestClient(ctx.hub.port);
  try {
    c.hello('x', 999);
    const e = await c.waitFor('error');
    assert.equal(e.body.code, ERR.PROTOCOL_MISMATCH);
    await c.waitClose(2000);
  } finally {
    c.destroy();
    await stop(ctx);
  }
});

test('未 hello 直接 auth.join 被拒', async () => {
  const ctx = await startHub();
  const c = new TestClient(ctx.hub.port);
  try {
    c.join(INVITE);
    const e = await c.waitFor('error');
    assert.equal(e.body.code, ERR.UNAUTHORIZED);
    await c.waitClose(2000);
  } finally {
    c.destroy();
    await stop(ctx);
  }
});

// ---------------------------------------------------------------------------
// 鉴权
// ---------------------------------------------------------------------------

test('邀请码错误返回 auth.err 1004', async () => {
  const ctx = await startHub();
  const c = new TestClient(ctx.hub.port);
  try {
    c.hello('x');
    await c.waitFor('welcome');
    c.join('WRONG1');
    const e = await c.waitFor('auth.err');
    assert.equal(e.body.code, ERR.BAD_INVITE);
    // 非致命，连接保持
    assert.equal(c.closed, false);
  } finally {
    c.destroy();
    await stop(ctx);
  }
});

test('正确邀请码后返回 auth.ok', async () => {
  const ctx = await startHub();
  const c = new TestClient(ctx.hub.port);
  try {
    const ok = await c.login('张三', INVITE);
    assert.ok(ok.body.user_id.startsWith('u_'));
    assert.equal(ok.body.name, '张三');
    assert.ok(Array.isArray(ok.body.channels));
    assert.ok(ok.body.channels.some((ch) => ch.id === DEFAULT_CHANNEL));
  } finally {
    c.destroy();
    await stop(ctx);
  }
});

test('邀请码不区分大小写', async () => {
  const ctx = await startHub();
  const c = new TestClient(ctx.hub.port);
  try {
    const ok = await c.login('张三', 'test123');
    assert.ok(ok.body.user_id);
  } finally {
    c.destroy();
    await stop(ctx);
  }
});

test('未鉴权发送 chat.send 返回 1003', async () => {
  const ctx = await startHub();
  const c = new TestClient(ctx.hub.port);
  try {
    c.hello('x');
    await c.waitFor('welcome');
    c.sendEnv({ type: 'chat.send', to: DEFAULT_CHANNEL, body: { kind: 'text', text: 'hi' } });
    const e = await c.waitFor('error');
    assert.equal(e.body.code, ERR.UNAUTHORIZED);
  } finally {
    c.destroy();
    await stop(ctx);
  }
});

// ---------------------------------------------------------------------------
// 心跳
// ---------------------------------------------------------------------------

test('ping 返回 pong', async () => {
  const ctx = await startHub();
  const c = new TestClient(ctx.hub.port);
  try {
    await c.login('A', INVITE);
    c.sendEnv({ type: 'ping' });
    const pong = await c.waitFor('pong');
    assert.ok(pong.body.time > 0);
  } finally {
    c.destroy();
    await stop(ctx);
  }
});

test('心跳超时会被踢下线', async () => {
  const ctx = await startHub({ deadTimeoutMs: 300 });
  const c = new TestClient(ctx.hub.port);
  try {
    await c.login('A', INVITE);
    // 不发送任何帧，等待清扫
    await c.waitClose(3000);
    assert.equal(c.closed, true);
  } finally {
    c.destroy();
    await stop(ctx);
  }
});

test('持续 ping 不会被踢', async () => {
  const ctx = await startHub({ deadTimeoutMs: 400 });
  const c = new TestClient(ctx.hub.port);
  try {
    await c.login('A', INVITE);
    for (let i = 0; i < 5; i++) {
      await new Promise((r) => setTimeout(r, 150));
      c.sendEnv({ type: 'ping' });
      await c.waitFor('pong');
    }
    assert.equal(c.closed, false);
  } finally {
    c.destroy();
    await stop(ctx);
  }
});

// ---------------------------------------------------------------------------
// 聊天
// ---------------------------------------------------------------------------

test('群聊消息扇出给频道成员', async () => {
  const ctx = await startHub();
  const a = new TestClient(ctx.hub.port);
  const b = new TestClient(ctx.hub.port);
  try {
    await a.login('甲', INVITE);
    await b.login('乙', INVITE);

    a.sendEnv({ type: 'chat.send', to: DEFAULT_CHANNEL, body: { kind: 'text', text: '大家好' } });

    const ack = await a.waitFor('chat.ack');
    const recvA = await a.waitFor('chat.recv');
    const recvB = await b.waitFor('chat.recv');

    assert.equal(ack.body.seq, 1);
    assert.equal(recvA.seq, 1);
    assert.equal(recvB.seq, 1);
    assert.equal(recvB.body.text, '大家好');
    assert.equal(recvB.from, recvA.from);
  } finally {
    a.destroy();
    b.destroy();
    await stop(ctx);
  }
});

test('卡片随 chat.send 落库并跨端回显（客户端插件发交互卡片）', async () => {
  const ctx = await startHub();
  const a = new TestClient(ctx.hub.port);
  const b = new TestClient(ctx.hub.port);
  try {
    await a.login('甲', INVITE);
    await b.login('乙', INVITE);

    a.sendEnv({
      type: 'chat.send', to: DEFAULT_CHANNEL, via: 'myplugin',
      body: {
        kind: 'text', text: '请确认',
        card: { title: '审批', plugin: 'myplugin', actions: [{ id: 'ok', label: '好' }] },
      },
    });
    const ack = await a.waitFor('chat.ack');
    const recvB = await b.waitFor('chat.recv');
    assert.equal(ack.body.seq, 1);
    assert.equal(recvB.body.text, '请确认');
    assert.equal(recvB.body.card.title, '审批');
    assert.equal(recvB.body.card.plugin, 'myplugin');
    assert.equal(recvB.body.card.actions[0].id, 'ok');
  } finally {
    a.destroy();
    b.destroy();
    await stop(ctx);
  }
});

test('chat.send 的 card 非法（非对象）被拒', async () => {
  const ctx = await startHub();
  const a = new TestClient(ctx.hub.port);
  try {
    await a.login('甲', INVITE);
    a.sendEnv({ type: 'chat.send', to: DEFAULT_CHANNEL, body: { kind: 'text', text: 'x', card: 'oops' } });
    const err = await a.waitFor('error');
    assert.ok(err && err.body && typeof err.body.code === 'number', '非法 card 应返回错误帧');
  } finally {
    a.destroy();
    await stop(ctx);
  }
});

test('代发 via 跨端回显，非法 via 被拒', async () => {
  const ctx = await startHub();
  const a = new TestClient(ctx.hub.port);
  const b = new TestClient(ctx.hub.port);
  try {
    await a.login('甲', INVITE);
    await b.login('乙', INVITE);

    a.sendEnv({ type: 'chat.send', to: DEFAULT_CHANNEL, via: 'hub', body: { kind: 'text', text: '代发' } });
    const ack = await a.waitFor('chat.ack');
    const recvA = await a.waitFor('chat.recv');
    const recvB = await b.waitFor('chat.recv');
    assert.equal(ack.body.seq, 1);
    assert.equal(recvA.via, 'hub');
    assert.equal(recvB.via, 'hub');
    assert.equal(recvB.body.text, '代发');

    a.sendEnv({ type: 'chat.send', to: DEFAULT_CHANNEL, via: 'bad via!', body: { kind: 'text', text: 'x' } });
    const err = await a.waitFor('error');
    assert.ok(err && err.body && typeof err.body.code === 'number', '非法 via 应返回错误帧');
  } finally {
    a.destroy();
    b.destroy();
    await stop(ctx);
  }
});

test('私聊消息只投递给双方', async () => {
  const ctx = await startHub();
  const a = new TestClient(ctx.hub.port);
  const b = new TestClient(ctx.hub.port);
  const c = new TestClient(ctx.hub.port);
  try {
    const okA = await a.login('甲', INVITE);
    const okB = await b.login('乙', INVITE);
    await c.login('丙', INVITE);

    a.sendEnv({ type: 'chat.send', to: okB.body.user_id, body: { kind: 'text', text: '悄悄话' } });

    const recvB = await b.waitFor('chat.recv');
    assert.equal(recvB.body.text, '悄悄话');
    assert.ok(recvB.to.startsWith('dm:'), `私聊频道 ID 应为 dm: 前缀，实际 ${recvB.to}`);
    assert.equal(recvB.from, okA.body.user_id);

    // 第三方不应收到
    await assert.rejects(() => c.waitFor('chat.recv', 300), /超时/);
  } finally {
    a.destroy();
    b.destroy();
    c.destroy();
    await stop(ctx);
  }
});

test('私聊频道在双方频道列表中出现', async () => {
  const ctx = await startHub();
  const a = new TestClient(ctx.hub.port);
  const b = new TestClient(ctx.hub.port);
  try {
    const okA = await a.login('甲', INVITE);
    const okB = await b.login('乙', INVITE);

    a.sendEnv({ type: 'chat.send', to: okB.body.user_id, body: { kind: 'text', text: 'hi' } });
    await a.waitFor('chat.ack');

    const channels = ctx.store.listUserChannels(okA.body.user_id).map((ch) => ch.id);
    assert.ok(channels.some((id) => id.startsWith('dm:')));
  } finally {
    a.destroy();
    b.destroy();
    await stop(ctx);
  }
});

test('空消息被拒绝', async () => {
  const ctx = await startHub();
  const a = new TestClient(ctx.hub.port);
  try {
    await a.login('甲', INVITE);
    a.sendEnv({ type: 'chat.send', to: DEFAULT_CHANNEL, body: { kind: 'text', text: '' } });
    const e = await a.waitFor('error');
    assert.equal(e.body.code, ERR.BAD_FRAME);
  } finally {
    a.destroy();
    await stop(ctx);
  }
});

test('超长消息被拒绝', async () => {
  const ctx = await startHub();
  const a = new TestClient(ctx.hub.port);
  try {
    await a.login('甲', INVITE);
    a.sendEnv({
      type: 'chat.send',
      to: DEFAULT_CHANNEL,
      body: { kind: 'text', text: 'x'.repeat(8001) },
    });
    const e = await a.waitFor('error');
    assert.equal(e.body.code, ERR.PAYLOAD_TOO_LARGE);
  } finally {
    a.destroy();
    await stop(ctx);
  }
});

test('向不存在的频道发送被拒', async () => {
  const ctx = await startHub();
  const a = new TestClient(ctx.hub.port);
  try {
    await a.login('甲', INVITE);
    a.sendEnv({ type: 'chat.send', to: '#nope', body: { kind: 'text', text: 'hi' } });
    const e = await a.waitFor('error');
    assert.equal(e.body.code, ERR.NOT_FOUND);
  } finally {
    a.destroy();
    await stop(ctx);
  }
});

test('重复发送同一 id 只落库一条', async () => {
  const ctx = await startHub();
  const a = new TestClient(ctx.hub.port);
  try {
    await a.login('甲', INVITE);
    const env = { type: 'chat.send', to: DEFAULT_CHANNEL, body: { kind: 'text', text: 'dup' } };

    a.sendEnv({ ...env, id: 'fixed-id-1' });
    const ack1 = await a.waitFor('chat.ack');
    a.sendEnv({ ...env, id: 'fixed-id-1' });
    const ack2 = await a.waitFor('chat.ack');

    assert.equal(ack1.body.seq, ack2.body.seq);
    assert.equal(ctx.store.maxSeq(), 1);
  } finally {
    a.destroy();
    await stop(ctx);
  }
});

// ---------------------------------------------------------------------------
// 同步
// ---------------------------------------------------------------------------

test('sync.pull 补拉历史消息', async () => {
  const ctx = await startHub();
  const a = new TestClient(ctx.hub.port);
  try {
    await a.login('甲', INVITE);
    for (let i = 0; i < 3; i++) {
      a.sendEnv({ type: 'chat.send', to: DEFAULT_CHANNEL, body: { kind: 'text', text: `m${i}` } });
      await a.waitFor('chat.ack');
    }

    a.sendEnv({ type: 'sync.pull', body: { channel: DEFAULT_CHANNEL, after_seq: 0 } });
    const chunk = await a.waitFor('sync.chunk');

    assert.equal(chunk.body.channel, DEFAULT_CHANNEL);
    assert.equal(chunk.body.msgs.length, 3);
    assert.equal(chunk.body.has_more, false);
    assert.deepEqual(chunk.body.msgs.map((m) => m.body.text), ['m0', 'm1', 'm2']);
    assert.deepEqual(chunk.body.msgs.map((m) => m.seq), [1, 2, 3]);
  } finally {
    a.destroy();
    await stop(ctx);
  }
});

test('sync.pull 分页', async () => {
  const ctx = await startHub();
  const a = new TestClient(ctx.hub.port);
  try {
    await a.login('甲', INVITE);
    for (let i = 0; i < 5; i++) {
      a.sendEnv({ type: 'chat.send', to: DEFAULT_CHANNEL, body: { kind: 'text', text: `m${i}` } });
      await a.waitFor('chat.ack');
    }

    a.sendEnv({ type: 'sync.pull', body: { channel: DEFAULT_CHANNEL, after_seq: 0, limit: 2 } });
    const p1 = await a.waitFor('sync.chunk');
    assert.equal(p1.body.msgs.length, 2);
    assert.equal(p1.body.has_more, true);

    a.sendEnv({ type: 'sync.pull', body: { channel: DEFAULT_CHANNEL, after_seq: p1.body.last_seq, limit: 2 } });
    const p2 = await a.waitFor('sync.chunk');
    assert.deepEqual(p2.body.msgs.map((m) => m.seq), [3, 4]);
  } finally {
    a.destroy();
    await stop(ctx);
  }
});

test('sync.pull 无权频道返回 1006', async () => {
  const ctx = await startHub();
  const a = new TestClient(ctx.hub.port);
  try {
    await a.login('甲', INVITE);
    ctx.store.ensureChannel({ id: '#secret', name: '机密', kind: 'channel' });

    a.sendEnv({ type: 'sync.pull', body: { channel: '#secret', after_seq: 0 } });
    const e = await a.waitFor('error');
    assert.equal(e.body.code, ERR.NOT_FOUND);
  } finally {
    a.destroy();
    await stop(ctx);
  }
});

// ---------------------------------------------------------------------------
// 在线状态
// ---------------------------------------------------------------------------

test('登录后其他人收到 presence', async () => {
  const ctx = await startHub();
  const a = new TestClient(ctx.hub.port);
  const b = new TestClient(ctx.hub.port);
  try {
    await a.login('甲', INVITE);
    await a.waitFor('presence');

    await b.login('乙', INVITE);
    const p = await a.waitFor('presence');
    assert.ok(p.body.users.some((u) => u.name === '乙'));
  } finally {
    a.destroy();
    b.destroy();
    await stop(ctx);
  }
});

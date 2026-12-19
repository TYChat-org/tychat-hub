import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

// 注意：不用 os.tmpdir()——受限环境里系统 TEMP 可能只读，统一放到工作区内
function makeTempDir(prefix) {
  const base = join(process.cwd(), 'build', 'tmp');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, prefix));
}

import { Store, DEFAULT_CHANNEL } from '../store.js';

/** 新建一个内存库 */
function fresh() {
  return new Store(':memory:');
}

function makeMsg(store, overrides = {}) {
  return store.appendMessage({
    id: overrides.id ?? `m_${Math.random().toString(16).slice(2, 10)}`,
    channel: overrides.channel ?? DEFAULT_CHANNEL,
    sender: overrides.sender ?? 'u_alice',
    ts: overrides.ts ?? 1_700_000_000_000,
    kind: overrides.kind ?? 'text',
    body: overrides.body ?? { kind: 'text', text: 'hello' },
    replyTo: overrides.replyTo ?? null,
  });
}

// ---------------------------------------------------------------------------
// 初始化
// ---------------------------------------------------------------------------

test('全新数据库自动创建默认频道', () => {
  const s = fresh();
  const ch = s.getChannel(DEFAULT_CHANNEL);
  assert.ok(ch);
  assert.equal(ch.kind, 'channel');
  assert.equal(ch.id, DEFAULT_CHANNEL);
  s.close();
});

test('内存库 maxSeq 初始为 0', () => {
  const s = fresh();
  assert.equal(s.maxSeq(), 0);
  s.close();
});

// ---------------------------------------------------------------------------
// 用户
// ---------------------------------------------------------------------------

test('用户 upsert 与查询', () => {
  const s = fresh();
  const u = s.upsertUser({ id: 'u_a1', name: '张三' });
  assert.equal(u.id, 'u_a1');
  assert.equal(u.name, '张三');
  assert.equal(u.banned, 0);

  // 更新同名用户
  s.upsertUser({ id: 'u_a1', name: '张三丰' });
  assert.equal(s.getUser('u_a1').name, '张三丰');

  assert.equal(s.listUsers().length, 1);
  s.close();
});

test('findOrCreateUserByName 幂等', () => {
  const s = fresh();
  const a = s.findOrCreateUserByName('李四');
  assert.equal(a.created, true);

  const b = s.findOrCreateUserByName('李四');
  assert.equal(b.created, false);
  assert.equal(b.user.id, a.user.id);
  assert.equal(s.listUsers().length, 1);
  s.close();
});

test('touchUser 更新 last_seen', () => {
  const s = fresh();
  s.upsertUser({ id: 'u_t', name: 'T' });
  s.touchUser('u_t', 123456);
  assert.equal(s.getUser('u_t').last_seen, 123456);
  s.close();
});

// ---------------------------------------------------------------------------
// 频道与成员
// ---------------------------------------------------------------------------

test('ensureChannel 幂等', () => {
  const s = fresh();
  const a = s.ensureChannel({ id: '#dev', name: '开发', kind: 'channel' });
  const b = s.ensureChannel({ id: '#dev', name: '开发', kind: 'channel' });
  assert.equal(a.id, b.id);
  assert.equal(s.listChannels().length, 2); // #general + #dev
  s.close();
});

test('成员增删与查询', () => {
  const s = fresh();
  s.upsertUser({ id: 'u_a', name: 'A' });
  s.upsertUser({ id: 'u_b', name: 'B' });

  s.addMember(DEFAULT_CHANNEL, 'u_a');
  s.addMember(DEFAULT_CHANNEL, 'u_b');
  s.addMember(DEFAULT_CHANNEL, 'u_a'); // 重复加入不报错

  assert.equal(s.listMembers(DEFAULT_CHANNEL).length, 2);
  assert.equal(s.isMember(DEFAULT_CHANNEL, 'u_a'), true);

  s.removeMember(DEFAULT_CHANNEL, 'u_a');
  assert.equal(s.isMember(DEFAULT_CHANNEL, 'u_a'), false);
  assert.equal(s.listMembers(DEFAULT_CHANNEL).length, 1);
  s.close();
});

test('listMemberDetails 带昵称', () => {
  const s = fresh();
  s.upsertUser({ id: 'u_a', name: '张三' });
  s.addMember(DEFAULT_CHANNEL, 'u_a');
  const details = s.listMemberDetails(DEFAULT_CHANNEL);
  assert.equal(details.length, 1);
  assert.equal(details[0].name, '张三');
  assert.equal(details[0].id, 'u_a');
  s.close();
});

test('listUserChannels 只返回所属频道', () => {
  const s = fresh();
  s.upsertUser({ id: 'u_a', name: 'A' });
  s.ensureChannel({ id: '#dev', name: '开发', kind: 'channel' });
  s.addMember(DEFAULT_CHANNEL, 'u_a');

  const chans = s.listUserChannels('u_a');
  assert.equal(chans.length, 1);
  assert.equal(chans[0].id, DEFAULT_CHANNEL);
  s.close();
});

// ---------------------------------------------------------------------------
// 消息
// ---------------------------------------------------------------------------

test('seq 从 1 开始全局单调递增', () => {
  const s = fresh();
  const a = makeMsg(s);
  const b = makeMsg(s);
  const c = makeMsg(s);
  assert.equal(a.seq, 1);
  assert.equal(b.seq, 2);
  assert.equal(c.seq, 3);
  assert.equal(s.maxSeq(), 3);
  s.close();
});

test('同一 id 重复写入是幂等的', () => {
  const s = fresh();
  const first = makeMsg(s, { id: 'fixed-1' });
  const second = makeMsg(s, { id: 'fixed-1' });

  assert.equal(first.seq, second.seq);
  assert.equal(second.duplicate, true);
  assert.equal(first.duplicate, false);

  const { msgs } = s.messagesAfter(DEFAULT_CHANNEL, 0);
  assert.equal(msgs.length, 1);
  s.close();
});

test('消息信封字段正确', () => {
  const s = fresh();
  const r = makeMsg(s, { body: { kind: 'text', text: '你好' } });
  const env = r.message;

  assert.equal(env.type, 'chat.recv');
  assert.equal(env.from, 'u_alice');
  assert.equal(env.to, DEFAULT_CHANNEL);
  assert.equal(env.seq, 1);
  assert.deepEqual(env.body, { kind: 'text', text: '你好' });
  s.close();
});

test('replyTo 会写入并回显', () => {
  const s = fresh();
  const r = makeMsg(s, { replyTo: 'orig-id' });
  assert.equal(r.message.reply_to, 'orig-id');
  s.close();
});

test('messagesAfter 按 seq 升序返回', () => {
  const s = fresh();
  for (let i = 0; i < 5; i++) makeMsg(s);
  const { msgs } = s.messagesAfter(DEFAULT_CHANNEL, 0);
  assert.deepEqual(msgs.map((m) => m.seq), [1, 2, 3, 4, 5]);
  s.close();
});

test('messagesAfter 尊重 afterSeq', () => {
  const s = fresh();
  for (let i = 0; i < 5; i++) makeMsg(s);
  const { msgs } = s.messagesAfter(DEFAULT_CHANNEL, 3);
  assert.deepEqual(msgs.map((m) => m.seq), [4, 5]);
  s.close();
});

test('messagesAfter 分页与 hasMore', () => {
  const s = fresh();
  for (let i = 0; i < 25; i++) makeMsg(s);

  const page1 = s.messagesAfter(DEFAULT_CHANNEL, 0, 10);
  assert.equal(page1.msgs.length, 10);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.lastSeq, 10);

  const page2 = s.messagesAfter(DEFAULT_CHANNEL, page1.lastSeq, 10);
  assert.equal(page2.msgs.length, 10);
  assert.equal(page2.lastSeq, 20);
  assert.equal(page2.hasMore, true);

  const page3 = s.messagesAfter(DEFAULT_CHANNEL, page2.lastSeq, 10);
  assert.equal(page3.msgs.length, 5);
  assert.equal(page3.hasMore, false);
  assert.equal(page3.lastSeq, 25);
  s.close();
});

test('messagesAfter 频道隔离', () => {
  const s = fresh();
  s.ensureChannel({ id: '#dev', name: '开发', kind: 'channel' });
  makeMsg(s, { channel: DEFAULT_CHANNEL });
  makeMsg(s, { channel: '#dev' });
  makeMsg(s, { channel: DEFAULT_CHANNEL });

  const a = s.messagesAfter(DEFAULT_CHANNEL, 0);
  const b = s.messagesAfter('#dev', 0);
  assert.equal(a.msgs.length, 2);
  assert.equal(b.msgs.length, 1);
  assert.equal(b.msgs[0].seq, 2);
  s.close();
});

test('messagesAfter 空频道返回空页', () => {
  const s = fresh();
  const r = s.messagesAfter('#nope', 0);
  assert.deepEqual(r.msgs, []);
  assert.equal(r.hasMore, false);
  assert.equal(r.lastSeq, 0);
  s.close();
});

test('limit 被夹在合法范围', () => {
  const s = fresh();
  for (let i = 0; i < 3; i++) makeMsg(s);
  assert.equal(s.messagesAfter(DEFAULT_CHANNEL, 0, 0).msgs.length, 1);
  assert.equal(s.messagesAfter(DEFAULT_CHANNEL, 0, -5).msgs.length, 1);
  s.close();
});

test('lastMessage 返回该频道最新一条', () => {
  const s = fresh();
  s.ensureChannel({ id: '#dev', name: '开发', kind: 'channel' });
  makeMsg(s);
  makeMsg(s, { channel: '#dev', body: { kind: 'text', text: 'dev-last' } });

  assert.equal(s.lastMessage(DEFAULT_CHANNEL).body.text, 'hello');
  assert.equal(s.lastMessage('#dev').body.text, 'dev-last');
  s.close();
});

// ---------------------------------------------------------------------------
// 已读水位
// ---------------------------------------------------------------------------

test('cursor 单调递增，不会回退', () => {
  const s = fresh();
  s.setCursor('u_a', DEFAULT_CHANNEL, 5);
  assert.equal(s.getCursor('u_a', DEFAULT_CHANNEL), 5);

  s.setCursor('u_a', DEFAULT_CHANNEL, 3); // 回退请求被忽略
  assert.equal(s.getCursor('u_a', DEFAULT_CHANNEL), 5);

  s.setCursor('u_a', DEFAULT_CHANNEL, 9);
  assert.equal(s.getCursor('u_a', DEFAULT_CHANNEL), 9);
  s.close();
});

test('未设置过 cursor 返回 0', () => {
  const s = fresh();
  assert.equal(s.getCursor('u_nobody', DEFAULT_CHANNEL), 0);
  s.close();
});

// ---------------------------------------------------------------------------
// 持久化
// ---------------------------------------------------------------------------

test('文件库关闭重开后数据仍在', () => {
  const dir = makeTempDir('tychat-store-');
  const path = join(dir, 'test.db');

  try {
    const s1 = new Store(path);
    s1.upsertUser({ id: 'u_p', name: '持久' });
    s1.addMember(DEFAULT_CHANNEL, 'u_p');
    makeMsg(s1, { sender: 'u_p', body: { kind: 'text', text: '落库' } });
    const before = s1.maxSeq();
    s1.close();

    const s2 = new Store(path);
    assert.equal(s2.getUser('u_p').name, '持久');
    assert.equal(s2.maxSeq(), before);
    const { msgs } = s2.messagesAfter(DEFAULT_CHANNEL, 0);
    assert.equal(msgs[0].body.text, '落库');
    s2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('文件库重启后 seq 继续递增，不重置', () => {
  const dir = makeTempDir('tychat-seq-');
  const path = join(dir, 'seq.db');

  try {
    const s1 = new Store(path);
    makeMsg(s1);
    makeMsg(s1);
    s1.close();

    const s2 = new Store(path);
    const r = makeMsg(s2);
    assert.equal(r.seq, 3);
    s2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('appendMessage 保存 via 并在信封中回显', () => {
  const s = fresh();
  const r = s.appendMessage({
    id: 'm_via_1',
    channel: DEFAULT_CHANNEL,
    sender: 'u_alice',
    ts: 1_700_000_000_001,
    kind: 'text',
    body: { kind: 'text', text: '代发' },
    via: 'hub',
  });
  assert.equal(r.message.via, 'hub');
  const page = s.messagesAfter(DEFAULT_CHANNEL, 0, 10);
  assert.equal(page.msgs[0].via, 'hub');

  const plain = s.appendMessage({
    id: 'm_via_2',
    channel: DEFAULT_CHANNEL,
    sender: 'u_alice',
    ts: 1_700_000_000_002,
    kind: 'text',
    body: { kind: 'text', text: '普通' },
  });
  assert.equal(plain.message.via, undefined);
  assert.ok(!('via' in plain.message));
  s.close();
});

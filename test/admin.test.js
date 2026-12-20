/**
 * 管理命令测试：命令解析 + 对 Hub 的真实效果。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { Hub } from '../hub.js';
import { Store, DEFAULT_CHANNEL } from '../store.js';
import { runAdminCommand } from '../admin.js';
import { TestClient } from './helpers/test-client.js';

const silent = { info() {}, warn() {}, error() {} };
const INVITE = 'ADMIN1';

async function startHub() {
  const store = new Store(':memory:');
  const hub = new Hub({ store, invite: INVITE, port: 0, logger: silent });
  await hub.start();
  return {
    hub,
    store,
    async close() {
      await hub.close();
      store.close();
    },
  };
}

// ---------------------------------------------------------------------------
// 纯命令（无网络）
// ---------------------------------------------------------------------------

test('help 列出命令', async () => {
  const ctx = await startHub();
  try {
    const out = runAdminCommand(ctx.hub, 'help');
    assert.match(out, /status/);
    assert.match(out, /online/);
    assert.match(out, /kick/);
  } finally {
    await ctx.close();
  }
});

test('未知命令给出提示', async () => {
  const ctx = await startHub();
  try {
    const out = runAdminCommand(ctx.hub, 'foobar');
    assert.match(out, /未知命令/);
    assert.match(out, /help/);
  } finally {
    await ctx.close();
  }
});

test('status 含端口、邀请码、在线数', async () => {
  const ctx = await startHub();
  try {
    const out = runAdminCommand(ctx.hub, 'status');
    assert.match(out, /监听/);
    assert.match(out, new RegExp(INVITE));
    assert.match(out, /在线/);
  } finally {
    await ctx.close();
  }
});

test('online 无人在线时给出提示', async () => {
  const ctx = await startHub();
  try {
    assert.match(runAdminCommand(ctx.hub, 'online'), /没有在线用户/);
  } finally {
    await ctx.close();
  }
});

test('invite 显示与更新', async () => {
  const ctx = await startHub();
  try {
    assert.match(runAdminCommand(ctx.hub, 'invite'), new RegExp(INVITE));

    const out = runAdminCommand(ctx.hub, 'invite new');
    assert.match(out, /邀请码已更新/);

    const now = ctx.hub.invite;
    assert.notEqual(now, INVITE);
    assert.equal(now.length, 6);
  } finally {
    await ctx.close();
  }
});

test('msg 缺参数时提示用法', async () => {
  const ctx = await startHub();
  try {
    assert.match(runAdminCommand(ctx.hub, 'msg'), /用法/);
  } finally {
    await ctx.close();
  }
});

test('stats 输出汇总', async () => {
  const ctx = await startHub();
  try {
    const out = runAdminCommand(ctx.hub, 'stats');
    assert.match(out, /消息总数/);
    assert.match(out, /用户总数/);
  } finally {
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------
// 对真实连接生效
// ---------------------------------------------------------------------------

test('online 列出已登录用户', async () => {
  const ctx = await startHub();
  const a = new TestClient(ctx.hub.port);
  const b = new TestClient(ctx.hub.port);
  try {
    await a.login('张三', INVITE);
    await b.login('李四', INVITE);

    const out = runAdminCommand(ctx.hub, 'online');
    assert.match(out, /张三/);
    assert.match(out, /李四/);
    assert.match(out, /在线用户（2）/);
  } finally {
    a.destroy();
    b.destroy();
    await ctx.close();
  }
});

test('kick 断开指定用户', async () => {
  const ctx = await startHub();
  const a = new TestClient(ctx.hub.port);
  const b = new TestClient(ctx.hub.port);
  try {
    await a.login('张三', INVITE);
    await b.login('李四', INVITE);

    const out = runAdminCommand(ctx.hub, 'kick 张三');
    assert.match(out, /已断开：张三/);

    // 被踢的一方连接会关闭
    await a.waitClose(2000);
    assert.equal(a.closed, true);

    // 另一个不受影响
    assert.equal(b.closed, false);
    assert.match(runAdminCommand(ctx.hub, 'online'), /李四/);
  } finally {
    a.destroy();
    b.destroy();
    await ctx.close();
  }
});

test('kick 找不到用户时提示', async () => {
  const ctx = await startHub();
  const a = new TestClient(ctx.hub.port);
  try {
    await a.login('张三', INVITE);
    assert.match(runAdminCommand(ctx.hub, 'kick 王五'), /没有找到/);
  } finally {
    a.destroy();
    await ctx.close();
  }
});

test('msg 以系统身份送达频道', async () => {
  const ctx = await startHub();
  const a = new TestClient(ctx.hub.port);
  try {
    await a.login('张三', INVITE);

    const out = runAdminCommand(ctx.hub, 'msg 服务器 10 分钟后维护');
    assert.match(out, /已发送到 #general/);

    const recv = await a.waitFor('chat.recv');
    assert.equal(recv.from, 'system');
    assert.equal(recv.body.text, '服务器 10 分钟后维护');
    assert.equal(recv.to, DEFAULT_CHANNEL);
  } finally {
    a.destroy();
    await ctx.close();
  }
});

test('invite new 后旧码无法登录、新码可用', async () => {
  const ctx = await startHub();
  const old = new TestClient(ctx.hub.port);
  const fresh = new TestClient(ctx.hub.port);
  try {
    runAdminCommand(ctx.hub, 'invite new');
    const newInvite = ctx.hub.invite;
    assert.notEqual(newInvite, INVITE);

    // 旧码被拒
    old.hello('老码用户');
    await old.waitFor('welcome');
    old.join(INVITE);
    const e = await old.waitFor('auth.err');
    assert.ok(e, '旧邀请码应被拒绝');

    // 新码可以登录
    const ok = await fresh.login('新码用户', newInvite);
    assert.equal(ok.type, 'auth.ok');
  } finally {
    old.destroy();
    fresh.destroy();
    await ctx.close();
  }
});

test('channels 列出频道与成员数', async () => {
  const ctx = await startHub();
  const a = new TestClient(ctx.hub.port);
  try {
    await a.login('张三', INVITE);

    const out = runAdminCommand(ctx.hub, 'channels');
    assert.match(out, /#general/);
    assert.match(out, /成员 1/);
  } finally {
    a.destroy();
    await ctx.close();
  }
});

// ---------------------------------------------------------------------------
// 封禁 / 解封
// ---------------------------------------------------------------------------

test('ban 在线用户：断开并拒绝重连', async () => {
  const ctx = await startHub();
  const a = new TestClient(ctx.hub.port);
  let b = null;
  try {
    await a.login('张三', INVITE);

    const out = runAdminCommand(ctx.hub, 'ban 张三');
    assert.match(out, /已封禁/);
    assert.match(out, /已断开 张三/);

    await a.waitClose(2000);
    assert.equal(a.closed, true);

    // 新连接被直接拒绝（FORBIDDEN = 1010）
    b = new TestClient(ctx.hub.port);
    const err = await b.waitFor('error', 3000);
    assert.equal(err.body.code, 1010);
  } finally {
    a.destroy();
    b?.destroy();
    await ctx.close();
  }
});

test('ban 一个 IP 字符串', async () => {
  const ctx = await startHub();
  try {
    const out = runAdminCommand(ctx.hub, 'ban 127.0.0.1');
    assert.match(out, /已封禁 127\.0\.0\.1/);

    const blocked = new TestClient(ctx.hub.port);
    try {
      const err = await blocked.waitFor('error', 3000);
      assert.equal(err.body.code, 1010);
    } finally {
      blocked.destroy();
    }
  } finally {
    await ctx.close();
  }
});

test('unban 后可以重新连接', async () => {
  const ctx = await startHub();
  try {
    runAdminCommand(ctx.hub, 'ban 127.0.0.1');
    assert.equal(ctx.hub.isBanned('127.0.0.1'), true);

    const out = runAdminCommand(ctx.hub, 'unban 127.0.0.1');
    assert.match(out, /已解封/);
    assert.equal(ctx.hub.isBanned('127.0.0.1'), false);

    const ok = new TestClient(ctx.hub.port);
    try {
      const auth = await ok.login('新用户', INVITE);
      assert.equal(auth.type, 'auth.ok');
    } finally {
      ok.destroy();
    }
  } finally {
    await ctx.close();
  }
});

test('bans 列出封禁记录', async () => {
  const ctx = await startHub();
  try {
    runAdminCommand(ctx.hub, 'ban 192.168.1.50');
    const out = runAdminCommand(ctx.hub, 'bans');
    assert.match(out, /已封禁的 IP（1）/);
    assert.match(out, /192\.168\.1\.50/);
  } finally {
    await ctx.close();
  }
});

test('ban 不存在的标识符时给出提示', async () => {
  const ctx = await startHub();
  try {
    const out = runAdminCommand(ctx.hub, 'ban 不存在的人');
    assert.match(out, /没有找到/);
  } finally {
    await ctx.close();
  }
});

test('封禁列表持久化到文件', async () => {
  const base = join(process.cwd(), 'build', 'tmp');
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, 'ban-'));
  const banFile = join(dir, 'bans.json');
  try {
    const s1 = new Store(':memory:');
    const h1 = new Hub({ store: s1, invite: INVITE, port: 0, logger: silent, banFile });
    h1.ban('203.0.113.7');
    s1.close();

    const s2 = new Store(':memory:');
    const h2 = new Hub({ store: s2, invite: INVITE, port: 0, logger: silent, banFile });
    assert.equal(h2.isBanned('203.0.113.7'), true);
    s2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('IPv6 映射地址也能匹配', async () => {
  const ctx = await startHub();
  try {
    runAdminCommand(ctx.hub, 'ban 127.0.0.1');
    assert.equal(ctx.hub.isBanned('::ffff:127.0.0.1'), true);
  } finally {
    await ctx.close();
  }
});

test('audit 命令显示最近审计记录（无记录时给出提示）', async () => {
  const ctx = await startHub();
  try {
    const kernel = {
      auditPersisted: true,
      auditQuery: () => [
        { ts: Date.now(), pluginId: 'p1', action: 'host.send', permission: 'ChatSend' },
      ],
    };
    const out = runAdminCommand(ctx.hub, 'audit 10', { kernel });
    assert.match(out, /p1/);
    assert.match(out, /host\.send/);
    assert.match(out, /ChatSend/);
    assert.match(out, /落盘/);
    const empty = runAdminCommand(ctx.hub, 'audit', { kernel: { auditPersisted: false, auditQuery: () => [] } });
    assert.match(empty, /没有审计记录/);
    assert.match(runAdminCommand(ctx.hub, 'audit'), /内核未接入/);
  } finally {
    await ctx.close();
  }
});

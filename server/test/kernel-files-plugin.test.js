import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';

import { Hub } from '../hub.js';
import { Store } from '../store.js';
import { ServerKernel } from '../kernel/kernel.js';
import { TestClient } from './helpers/test-client.js';

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const INVITE = 'TEST123';

function makeDataDir() {
  const base = join(process.cwd(), 'build', 'tmp');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, 'xprs-s5-'));
}

/** 仓库根下有 ServerExPlugin/FileTransferServerTool，正好作为 hubDir 的插件目录 */
async function setupFilesPlugin(trustPolicy = 'off') {
  const dataDir = makeDataDir();
  const store = new Store(':memory:');
  const hub = new Hub({ store, invite: INVITE, port: 0, bind: '127.0.0.1', logger: silent });
  const kernel = new ServerKernel({
    hubDir: process.cwd(),
    hub,
    store,
    dataDir,
    trustPolicy,
    logger: silent,
  });
  hub.setKernel(kernel);

  const count = await kernel.scan();
  const activated = await kernel.activate('FileTransferServerTool');
  await hub.start();

  const provider = kernel.capability('file.transfer');
  if (provider) await provider.start(0, { maxSize: 2 * 1024 * 1024 });

  return { dataDir, store, hub, kernel, provider, count, activated };
}

async function teardown(ctx) {
  await ctx.kernel.stopAll();
  await ctx.hub.close();
  ctx.store.close();
}

test('FileTransferServerTool 经内核激活并注册 file.transfer 能力', async () => {
  const ctx = await setupFilesPlugin();
  try {
    assert.ok(ctx.count >= 1);
    assert.equal(ctx.activated, true);
    assert.equal(ctx.kernel.stateOf('FileTransferServerTool'), 'Active');
    assert.deepEqual(ctx.kernel.registry.providers('file.transfer'), ['FileTransferServerTool']);
    assert.ok(ctx.provider);
    assert.ok(ctx.provider.port > 0);
    assert.equal(ctx.provider.maxSize, 2 * 1024 * 1024);
  } finally {
    await teardown(ctx);
  }
});

test('经 FileTransferServerTool：auth.ok 字段兼容 + 上传下载（含 Range）+ 断线撤销 token', async () => {
  const ctx = await setupFilesPlugin();
  const c = new TestClient(ctx.hub.port);
  try {
    const ok = await c.login('张三', INVITE);

    assert.equal(ok.body.file_port, ctx.provider.port);
    assert.ok(ok.body.file_token);
    assert.equal(ok.body.max_file_size, 2 * 1024 * 1024);

    const token = ok.body.file_token;
    const port = ok.body.file_port;

    const up = await fetch(`http://127.0.0.1:${port}/api/files`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'X-TyChat-Filename': encodeURIComponent('a.txt'),
        'Content-Type': 'application/octet-stream',
      },
      body: Buffer.from('hello world'),
    });
    assert.equal(up.status, 200);
    const meta = await up.json();

    const dl = await fetch(`http://127.0.0.1:${port}/api/files/${meta.id}`, {
      headers: { Authorization: `Bearer ${token}`, Range: 'bytes=6-' },
    });
    assert.equal(dl.status, 206);
    assert.equal(await dl.text(), 'world');

    // 断开连接 → token 失效
    c.destroy();
    await c.waitClose().catch(() => {});
    await new Promise((r) => setTimeout(r, 150));

    const after = await fetch(`http://127.0.0.1:${port}/api/files/${meta.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(after.status, 401);
  } finally {
    await teardown(ctx);
  }
});

test('默认 trustPolicy=enforce：未信任的 files 不激活，Hub 文件服务未启用', async () => {
  const dataDir = makeDataDir();
  const store = new Store(':memory:');
  const hub = new Hub({ store, invite: INVITE, port: 0, bind: '127.0.0.1', logger: silent });
  const kernel = new ServerKernel({
    hubDir: process.cwd(),
    hub,
    store,
    dataDir,
    logger: silent,
  });
  hub.setKernel(kernel);

  await kernel.scan();
  assert.equal(await kernel.activate('FileTransferServerTool'), false);
  assert.equal(kernel.stateOf('FileTransferServerTool'), 'Armed');
  assert.match(kernel.find('FileTransferServerTool').error, /未被信任/);
  assert.equal(kernel.capability('file.transfer'), null);

  await hub.start();
  const c = new TestClient(hub.port);
  try {
    const auth = await c.login('李四', INVITE);
    assert.equal(auth.body.file_port, 0);
    assert.equal(auth.body.file_token, null);
  } finally {
    c.destroy();
    await kernel.stopAll();
    await hub.close();
    store.close();
  }
});

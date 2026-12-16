/**
 * 文件传输端到端测试：登录 → 拿 file_token → HTTP 上传 → 发文件消息 → 另一客户端下载。
 * 走真实 Hub + FileService，验证 token 下发、文件落库、消息广播、断线撤销。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import { Hub } from '../hub.js';
import { Store, DEFAULT_CHANNEL } from '../store.js';
import { FileService } from '../../ServerExPlugin/FileTransferServerTool/file-service.mjs';
import { TestClient } from './helpers/test-client.js';

const silent = { info() {}, warn() {}, error() {} };
const INVITE = 'E2EFILE';

async function start(ctx) {
  const dir = mkdtempSync(join(process.cwd(), 'build', 'tmp', 'e2e-file-'));
  const store = new Store(':memory:');
  const fileService = new FileService({ store, dir, maxSize: 4 * 1024 * 1024 });
  const hub = new Hub({ store, invite: INVITE, port: 0, bind: '127.0.0.1', logger: silent, fileService });
  await hub.start();
  await fileService.start(0);

  return {
    hub,
    store,
    fileService,
    dir,
    httpPort: fileService.port,
    async close() {
      await hub.close();
      await fileService.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function upload(port, token, name, buf) {
  return fetch(`http://127.0.0.1:${port}/api/files`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'X-TyChat-Filename': encodeURIComponent(name) },
    body: buf,
  });
}

test('端到端：登录下发 file_token，上传、发消息、另一客户端下载', async () => {
  const ctx = await start();
  const a = new TestClient(ctx.hub.port);
  const b = new TestClient(ctx.hub.port);
  try {
    const ok = await a.login('上传者', INVITE);
    assert.equal(typeof ok.body.file_token, 'string');
    assert.ok(ok.body.file_token.length > 0);
    assert.equal(ok.body.file_port, ctx.httpPort);
    assert.ok(ok.body.max_file_size > 0);

    const okB = await b.login('下载者', INVITE);
    const bToken = okB.body.file_token;

    // 上传
    const content = Buffer.from('文件传输端到端 hello 世界', 'utf8');
    const up = await upload(ctx.httpPort, ok.body.file_token, '端到端.txt', content);
    assert.equal(up.status, 200);
    const meta = await up.json();
    assert.match(meta.id, /^f_/);
    assert.equal(meta.size, content.length);
    assert.equal(meta.sha256, createHash('sha256').update(content).digest('hex'));

    // 发文件消息
    a.sendEnv({
      type: 'chat.send',
      to: DEFAULT_CHANNEL,
      body: {
        kind: 'file',
        file: { id: meta.id, name: meta.name, size: meta.size, mime: meta.mime, sha256: meta.sha256 },
      },
    });
    const ack = await a.waitFor('chat.ack');
    assert.ok(ack.body.seq >= 1);

    const recv = await b.waitFor('chat.recv');
    assert.equal(recv.body.kind, 'file');
    assert.equal(recv.body.file.id, meta.id);
    assert.equal(recv.body.file.size, content.length);

    // 另一客户端用自己 token 下载
    const dl = await fetch(`http://127.0.0.1:${ctx.httpPort}/api/files/${meta.id}`, {
      headers: { Authorization: `Bearer ${bToken}` },
    });
    assert.equal(dl.status, 200);
    assert.deepEqual(Buffer.from(await dl.arrayBuffer()), content);

    // 断线后 token 失效
    const tokenA = ok.body.file_token;
    a.destroy();
    await a.waitClose(2000);
    const after = await upload(ctx.httpPort, tokenA, 'x.txt', Buffer.from('x'));
    assert.equal(after.status, 401);
  } finally {
    a.destroy();
    b.destroy();
    await ctx.close();
  }
});

test('端到端：不存在的 file.id 发消息被拒', async () => {
  const ctx = await start();
  const c = new TestClient(ctx.hub.port);
  try {
    await c.login('甲', INVITE);
    c.sendEnv({
      type: 'chat.send',
      to: DEFAULT_CHANNEL,
      body: { kind: 'file', file: { id: 'f_0000000000000000', name: 'x' } },
    });
    const e = await c.waitFor('error');
    assert.equal(e.body.code, 1006);
  } finally {
    c.destroy();
    await ctx.close();
  }
});

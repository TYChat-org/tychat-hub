import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { Hub } from '../hub.js';
import { Store, DEFAULT_CHANNEL } from '../store.js';
import { ServerKernel, PLUGIN_DIR_NAME } from '../kernel/kernel.js';
import { TestClient } from './helpers/test-client.js';

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const INVITE = 'TEST123';
const tick = () => new Promise((r) => setImmediate(r));

function makeHubDir() {
  const base = join(process.cwd(), 'build', 'tmp');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, 'xprs-events-'));
}

/** 等条件成立（事件总线 setImmediate 派发 + 网络往返），超时抛错 */
async function waitUntil(pred, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error('等待条件超时');
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function startHubWithKernel() {
  const hubDir = makeHubDir();
  const store = new Store(':memory:');
  const hub = new Hub({ store, invite: INVITE, port: 0, logger: silent });
  const kernel = new ServerKernel({ hubDir, hub, store, trustPolicy: 'off', logger: silent });
  hub.setKernel(kernel);
  await kernel.scan();
  await hub.start();
  return {
    hubDir,
    store,
    hub,
    kernel,
    async stop() {
      await hub.close();
      store.close();
    },
  };
}

test('服务端事件：ConnOpened 接入，ConnClosed 匿名/已鉴权断开', async () => {
  const ctx = await startHubWithKernel();
  const opened = [];
  const closed = [];
  ctx.kernel.bus.on('probe', 'ConnOpened', (p) => opened.push(p));
  ctx.kernel.bus.on('probe', 'ConnClosed', (p) => closed.push(p));

  const anon = new TestClient(ctx.hub.port);
  try {
    await waitUntil(() => opened.length >= 1);
    assert.equal(typeof opened[0].ip, 'string');
    assert.ok(opened[0].ip.includes('127.0.0.1'));
    anon.destroy();
    await waitUntil(() => closed.length >= 1);
    assert.deepEqual(closed[0], {});
  } finally {
    anon.destroy();
  }

  const c = new TestClient(ctx.hub.port);
  try {
    const ok = await c.login('事件用户', INVITE);
    await waitUntil(() => opened.length >= 2);
    c.destroy();
    await waitUntil(() => closed.length >= 2);
    assert.equal(closed[closed.length - 1].userId, ok.body.user_id);
  } finally {
    c.destroy();
    await ctx.stop();
  }
});

test('服务端事件：ChatMessageInbound 在校验前发布并投影 id/from/to/body', async () => {
  const ctx = await startHubWithKernel();
  const inbound = [];
  ctx.kernel.bus.on('probe', 'ChatMessageInbound', (p) => inbound.push(p));
  const c = new TestClient(ctx.hub.port);
  try {
    const ok = await c.login('发言者', INVITE);

    // 空文本会被业务校验拒绝，但事件应在校验前已经发布
    c.sendEnv({ type: 'chat.send', to: DEFAULT_CHANNEL, body: { kind: 'text', text: '' } });
    await c.waitFor('error');
    await waitUntil(() => inbound.length >= 1);
    assert.equal(inbound[0].from, ok.body.user_id);
    assert.equal(inbound[0].to, DEFAULT_CHANNEL);
    assert.equal(typeof inbound[0].id, 'string');
    assert.deepEqual(inbound[0].body, { kind: 'text', text: '' });

    // 正常消息：事件 id 与 chat.ack 的 id 相同
    c.sendEnv({ type: 'chat.send', to: DEFAULT_CHANNEL, body: { kind: 'text', text: '你好' } });
    const ack = await c.waitFor('chat.ack');
    await waitUntil(() => inbound.length >= 2);
    assert.equal(inbound[1].id, ack.body.id);
    assert.deepEqual(inbound[1].body, { kind: 'text', text: '你好' });
  } finally {
    c.destroy();
    await ctx.stop();
  }
});

test('服务端事件：host.store.addFile/removeFile 发布 FileUploaded / FileDeleted', async () => {
  const hubDir = makeHubDir();
  const store = new Store(':memory:');
  const hub = new Hub({ store, invite: INVITE, logger: silent });
  const dir = join(hubDir, PLUGIN_DIR_NAME, 'evtstore');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'server-plugin.json'),
    JSON.stringify({
      apiVersion: 1,
      id: 'evtstore',
      name: 'evtstore',
      version: '1.0.0',
      runtime: { type: 'in-process', entry: 'main.mjs' },
      permissions: ['StorageWrite'],
      subscriptions: ['FileUploaded', 'FileDeleted'],
    }),
  );
  writeFileSync(
    join(dir, 'main.mjs'),
    `
    export function activate(host) {
      globalThis.__xprsEvtHost = host;
      globalThis.__xprsEvtLog = [];
      host.on('FileUploaded', (p) => globalThis.__xprsEvtLog.push({ topic: 'FileUploaded', payload: p }));
      host.on('FileDeleted', (p) => globalThis.__xprsEvtLog.push({ topic: 'FileDeleted', payload: p }));
    }
    export function deactivate() {}
  `,
  );

  const kernel = new ServerKernel({ hubDir, hub, store, trustPolicy: 'off', logger: silent });
  await kernel.scan();
  assert.equal(await kernel.activate('evtstore'), true);
  try {
    const host = globalThis.__xprsEvtHost;
    const file = host.store.addFile({
      id: 'f-evt-1',
      name: 'a.bin',
      size: 5,
      mime: 'application/octet-stream',
      sha256: 'abc',
      owner: 'u_1',
    });
    assert.equal(file.id, 'f-evt-1');
    await waitUntil(() => globalThis.__xprsEvtLog.length >= 1);
    assert.deepEqual(globalThis.__xprsEvtLog[0], {
      topic: 'FileUploaded',
      payload: { id: 'f-evt-1', name: 'a.bin', size: 5, sha256: 'abc' },
    });

    assert.equal(host.store.removeFile('f-evt-1'), true);
    await waitUntil(() => globalThis.__xprsEvtLog.length >= 2);
    assert.deepEqual(globalThis.__xprsEvtLog[1], {
      topic: 'FileDeleted',
      payload: { id: 'f-evt-1' },
    });

    // 再删不存在的记录：返回 false 且不再发事件
    assert.equal(host.store.removeFile('f-evt-1'), false);
    await tick();
    await tick();
    assert.equal(globalThis.__xprsEvtLog.length, 2);
    assert.equal(store.getFile('f-evt-1'), undefined);
  } finally {
    await kernel.deactivate('evtstore');
    delete globalThis.__xprsEvtHost;
    delete globalThis.__xprsEvtLog;
    store.close();
  }
});

test('服务端事件：进程外 HostCall 白名单包含 StoreRemoveFile 映射', () => {
  assert.equal(ServerKernel.PROCESS_HOST_METHODS.has('StoreRemoveFile'), true);
  assert.deepEqual(ServerKernel.PROCESS_HOST_DISPATCH.StoreRemoveFile, ['store', 'removeFile']);
});

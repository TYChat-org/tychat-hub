import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Hub } from '../hub.js';
import { Store } from '../store.js';
import { ServerKernel, PLUGIN_DIR_NAME } from '../kernel/kernel.js';

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function makeHubDir() {
  const base = join(process.cwd(), 'build', 'tmp');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, 'xprs-s6-'));
}

function makeHub() {
  const store = new Store(':memory:');
  const hub = new Hub({ store, invite: 'TEST123', port: 0, bind: '127.0.0.1', logger: silent });
  return { store, hub };
}

function manifest(id, extra = {}) {
  return {
    apiVersion: 1,
    id,
    name: id,
    version: '1.0.0',
    runtime: { type: 'process', entry: 'main.mjs' },
    ...extra,
  };
}

/**
 * 手动递归拷贝目录。
 * 不用 fs.cpSync({recursive:true})：本机 Node 24.13.0 上它复制目录会直接
 * 让进程以 0xC0000409 崩掉（copyFileSync 正常）。
 */
function copyDirSync(src, dst) {
  mkdirSync(dst, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const from = join(src, entry.name);
    const to = join(dst, entry.name);
    if (entry.isDirectory()) copyDirSync(from, to);
    else copyFileSync(from, to);
  }
}

async function waitUntil(pred, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (pred()) return true;
    if (Date.now() > deadline) throw new Error('等待条件超时');
    await new Promise((r) => setTimeout(r, 15));
  }
}

/** 生成一个不依赖 SDK 的最小进程插件脚本（内联协议实现） */
function workerCode({ activateBody = '', pipelineBody = '', helloResult = '{ apiVersion: 1 }' } = {}) {
  return `
import process from 'node:process';
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextId = 1;
const pending = new Map();
const eventHandlers = new Map();

function write(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }

function callHost(method, args) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    write({ jsonrpc: '2.0', id, method: 'HostCall', params: { method, args } });
  });
}

function onEvent(topic, fn) { eventHandlers.set(topic, fn); }

rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  if (msg.id !== undefined && msg.method === undefined) {
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error.message ?? 'host error'));
    else p.resolve(msg.result);
    return;
  }

  if (msg.method === 'Hello') {
    write({ jsonrpc: '2.0', id: msg.id, result: ${helloResult} });
    return;
  }

  if (msg.method === 'Activate') {
    (async () => {
      ${activateBody}
      write({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
    })().catch((err) =>
      write({ jsonrpc: '2.0', id: msg.id, error: { code: -1, message: String(err?.message ?? err) } }),
    );
    return;
  }

  if (msg.method === 'Deactivate') {
    write({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
    return;
  }

  if (msg.method === 'Pipeline') {
    const { stage, message } = msg.params ?? {};
    (async () => {
      ${pipelineBody}
      return { action: 'pass' };
    })().then(
      (result) => write({ jsonrpc: '2.0', id: msg.id, result }),
      (err) => write({ jsonrpc: '2.0', id: msg.id, error: { code: -1, message: String(err?.message ?? err) } }),
    );
    return;
  }

  if (msg.method === 'Event') {
    const { topic, payload } = msg.params ?? {};
    const fn = eventHandlers.get(topic);
    if (!fn) return;
    try {
      const ret = fn(payload);
      if (ret && typeof ret.catch === 'function') ret.catch(() => {});
    } catch { /* ignore */ }
  }
});
`;
}

function writeWorker(hubDir, id, opts = {}, manifestExtra = {}) {
  const dir = join(hubDir, PLUGIN_DIR_NAME, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'server-plugin.json'), JSON.stringify(manifest(id, manifestExtra)));
  writeFileSync(join(dir, 'main.mjs'), workerCode(opts));
  return dir;
}

async function teardown(kernel, store) {
  await kernel.stopAll();
  store.close();
}

// ---------------------------------------------------------------------------

test('进程外插件：hello 握手 + activate + 通过 host.call 发系统消息', async () => {
  const hubDir = makeHubDir();
  const { store, hub } = makeHub();
  writeWorker(
    hubDir,
    'worker',
    {
      activateBody: `await callHost('Send', ['#general', 'hello-from-process']);`,
    },
    { permissions: ['ChatSend'] },
  );

  const kernel = new ServerKernel({ hubDir, hub, store, trustPolicy: 'off', logger: silent });
  try {
    await kernel.scan();
    assert.equal(await kernel.activate('worker'), true);
    assert.equal(kernel.stateOf('worker'), 'Active');
    assert.equal(store.lastMessage('#general')?.body?.text, 'hello-from-process');

    assert.equal(await kernel.deactivate('worker'), true);
    assert.equal(kernel.stateOf('worker'), 'Stopped');
  } finally {
    await teardown(kernel, store);
  }
});

test('进程外插件：内核 publish 事件 → 插件收到 event 通知并调用 host.send', async () => {
  const hubDir = makeHubDir();
  const { store, hub } = makeHub();
  writeWorker(
    hubDir,
    'worker',
    {
      activateBody: `
        onEvent('ChatMessageStored', (payload) => {
          if (payload?.body?.text === '!ping') callHost('Send', ['#general', 'pong']);
        });
      `,
    },
    { permissions: ['ChatSend'], subscriptions: ['ChatMessageStored'] },
  );

  const kernel = new ServerKernel({ hubDir, hub, store, trustPolicy: 'off', logger: silent });
  try {
    await kernel.scan();
    assert.equal(await kernel.activate('worker'), true);

    kernel.publish('ChatMessageStored', { body: { kind: 'text', text: '!ping' } });
    await waitUntil(() => store.lastMessage('#general')?.body?.text === 'pong');
  } finally {
    await teardown(kernel, store);
  }
});

test('进程外插件：管道请求经 RPC 往返，可 drop', async () => {
  const hubDir = makeHubDir();
  const { store, hub } = makeHub();
  writeWorker(
    hubDir,
    'worker',
    {
      pipelineBody: `
        if (stage === 'Inbound' && message?.body?.text === 'bad') {
          return { action: 'drop' };
        }
      `,
    },
    { contributes: { pipelines: [{ stage: 'Inbound', priority: 10 }] } },
  );

  const kernel = new ServerKernel({ hubDir, hub, store, trustPolicy: 'off', logger: silent });
  try {
    await kernel.scan();
    assert.equal(await kernel.activate('worker'), true);

    const res = await kernel.runPipeline('Inbound', { body: { text: 'bad' } }, 3000);
    assert.equal(res.action, 'drop');
    assert.equal(res.decidedBy, 'worker');

    const pass = await kernel.runPipeline('Inbound', { body: { text: 'ok' } }, 3000);
    assert.equal(pass.action, 'pass');
  } finally {
    await teardown(kernel, store);
  }
});

test('进程外插件崩溃：状态变为 Failed 且错误信息含退出', async () => {
  const hubDir = makeHubDir();
  const { store, hub } = makeHub();
  writeWorker(hubDir, 'worker', {
    activateBody: `setTimeout(() => process.exit(3), 40);`,
  });

  const kernel = new ServerKernel({ hubDir, hub, store, trustPolicy: 'off', logger: silent });
  try {
    await kernel.scan();
    assert.equal(await kernel.activate('worker'), true);
    await waitUntil(() => kernel.stateOf('worker') === 'Failed');
    assert.match(kernel.find('worker').error, /退出/);
    assert.equal(kernel.procOf('worker'), null);
  } finally {
    await teardown(kernel, store);
  }
});

test('进程外插件 hello 返回不兼容 apiVersion → Failed', async () => {
  const hubDir = makeHubDir();
  const { store, hub } = makeHub();
  writeWorker(hubDir, 'worker', { helloResult: '{ apiVersion: 999 }' });

  const kernel = new ServerKernel({ hubDir, hub, store, trustPolicy: 'off', logger: silent });
  try {
    await kernel.scan();
    assert.equal(await kernel.activate('worker'), false);
    assert.equal(kernel.stateOf('worker'), 'Failed');
    assert.match(kernel.find('worker').error, /apiVersion/);
  } finally {
    await teardown(kernel, store);
  }
});

test('进程外插件调用不在白名单的 HostApi 方法会被拒绝', async () => {
  const hubDir = makeHubDir();
  const { store, hub } = makeHub();
  writeWorker(hubDir, 'worker', {
    activateBody: `
      let rejected = false;
      try { await callHost('provide', []); } catch (e) {
        rejected = String(e.message).includes('不允许');
      }
      if (!rejected) throw new Error('provide 不应被允许');
    `,
  });

  const kernel = new ServerKernel({ hubDir, hub, store, trustPolicy: 'off', logger: silent });
  try {
    await kernel.scan();
    assert.equal(await kernel.activate('worker'), true);
    assert.equal(kernel.stateOf('worker'), 'Active');
  } finally {
    await teardown(kernel, store);
  }
});

test('SDK + 示例插件 PingPong：独立进程收到事件后回复 pong', async () => {
  const hubDir = makeHubDir();
  const pluginRoot = join(hubDir, PLUGIN_DIR_NAME);
  mkdirSync(pluginRoot, { recursive: true });

  // SDK 与示例插件按部署时的相对位置摆放；示例插件用仓内测试夹具（与官方示例同步，见 check-fixtures）
  copyDirSync(join(REPO_ROOT, 'ServerExPlugin', '_sdk'), join(pluginRoot, '_sdk'));
  copyDirSync(
    join(REPO_ROOT, 'test', 'fixtures', 'PingPong'),
    join(pluginRoot, 'PingPong'),
  );

  const { store, hub } = makeHub();
  const kernel = new ServerKernel({ hubDir, hub, store, trustPolicy: 'off', logger: silent });
  try {
    await kernel.scan();
    // 插件目录 _sdk 以下划线开头，必须被扫描跳过
    assert.ok(kernel.find('PingPong'));
    assert.equal(kernel.has('_sdk'), false);

    assert.equal(await kernel.activate('PingPong'), true);
    assert.equal(kernel.stateOf('PingPong'), 'Active');

    kernel.publish('ChatMessageStored', {
      to: '#general',
      body: { kind: 'text', text: '!ping' },
    });
    await waitUntil(() => store.lastMessage('#general')?.body?.text === 'pong');
  } finally {
    await teardown(kernel, store);
  }
});


test('进程外插件 hello 未返回 apiVersion → Failed', async () => {
  const hubDir = makeHubDir();
  const { store, hub } = makeHub();
  writeWorker(hubDir, 'worker', { helloResult: '{}' });

  const kernel = new ServerKernel({ hubDir, hub, store, trustPolicy: 'off', logger: silent });
  try {
    await kernel.scan();
    assert.equal(await kernel.activate('worker'), false);
    assert.equal(kernel.stateOf('worker'), 'Failed');
    assert.match(kernel.find('worker').error, /apiVersion/);
  } finally {
    await teardown(kernel, store);
  }
});

test('进程外插件进程的 cwd 是插件目录，env 只继承白名单', async () => {
  const hubDir = makeHubDir();
  const { store, hub } = makeHub();
  process.env.TYCHAT_TEST_SECRET = 'top-secret';

  writeWorker(
    hubDir,
    'worker',
    {
      activateBody: `
        await callHost('Send', ['#general', [
          process.cwd(),
          process.env.TYCHAT_TEST_SECRET ?? 'absent',
          process.env.TYCHAT_PLUGIN_ID ?? '',
        ].join('|')]);
      `,
    },
    { permissions: ['ChatSend'] },
  );

  const kernel = new ServerKernel({ hubDir, hub, store, trustPolicy: 'off', logger: silent });
  try {
    await kernel.scan();
    assert.equal(await kernel.activate('worker'), true);

    const text = store.lastMessage('#general')?.body?.text ?? '';
    const [cwd, secret, pid] = text.split('|');
    assert.match(cwd, /ServerExPlugin/);
    assert.equal(secret, 'absent');
    assert.equal(pid, 'worker');
  } finally {
    delete process.env.TYCHAT_TEST_SECRET;
    await teardown(kernel, store);
  }
});

test('进程外插件 stdout 单行溢出会终止进程并标 Failed', async () => {
  const hubDir = makeHubDir();
  const { store, hub } = makeHub();
  writeWorker(hubDir, 'worker', {
    activateBody: `
      setTimeout(() => { process.stdout.write('x'.repeat(2 * 1024 * 1024)); }, 30);
    `,
  });

  const kernel = new ServerKernel({ hubDir, hub, store, trustPolicy: 'off', logger: silent });
  try {
    await kernel.scan();
    assert.equal(await kernel.activate('worker'), true);
    await waitUntil(() => kernel.stateOf('worker') === 'Failed', 4000);
    assert.match(kernel.find('worker').error, /stdout/);
  } finally {
    await teardown(kernel, store);
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { Hub } from '../hub.js';
import { Store } from '../store.js';
import { ServerKernel, PLUGIN_DIR_NAME } from '../kernel/kernel.js';
import { TestClient } from './helpers/test-client.js';

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const INVITE = 'TEST123';

function makeHubDir() {
  const base = join(process.cwd(), 'build', 'tmp');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, 'xprs-fix-'));
}

function manifest(id, extra = {}) {
  return {
    apiVersion: 1,
    id,
    name: id,
    version: '1.0.0',
    runtime: { type: 'in-process', entry: 'main.mjs' },
    ...extra,
  };
}

function writePlugin(hubDir, id, m, code) {
  const dir = join(hubDir, PLUGIN_DIR_NAME, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'server-plugin.json'), JSON.stringify(m));
  writeFileSync(join(dir, 'main.mjs'), code);
  return dir;
}

const tick = () => new Promise((r) => setImmediate(r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function teardown(kernel, store) {
  await kernel.stopAll();
  if (store) store.close();
}

// ---------------------------------------------------------------------------
// 严重问题 1：异步订阅者 reject 不应拖垮进程，且要上报 plugin.error
// ---------------------------------------------------------------------------

test('异步事件订阅者 reject 被捕获并上报 plugin.error（无 unhandledRejection）', async () => {
  const hubDir = makeHubDir();
  writePlugin(
    hubDir,
    'asyncBad',
    manifest('asyncBad', { subscriptions: ['topic.async'] }),
    `
    export function activate(host) {
      host.on('topic.async', async () => { throw new Error('boom-async'); });
    }
  `,
  );

  const kernel = new ServerKernel({ hubDir, trustPolicy: 'off', logger: silent });
  try {
    await kernel.scan();
    assert.equal(await kernel.activate('asyncBad'), true);

    const errs = [];
    kernel.on('pluginError', (e) => errs.push(e));
    const got = [];
    kernel.bus.on('probe', 'PluginError', (p) => got.push(p));

    kernel.publish('topic.async', { n: 1 });
    await sleep(60);

    assert.equal(errs.length, 1);
    assert.equal(errs[0].pluginId, 'asyncBad');
    assert.match(errs[0].message, /boom-async/);
    assert.ok(got.some((p) => p.pluginId === 'asyncBad' && /boom-async/.test(p.message)));
  } finally {
    await teardown(kernel, null);
  }
});

// ---------------------------------------------------------------------------
// 严重问题 2：超时/失败后迟到的 provide / on / onPipeline 被拒绝
// ---------------------------------------------------------------------------

test('activate 超时后迟到的 provide/on/onPipeline 被拒绝且无副作用', async () => {
  const hubDir = makeHubDir();
  writePlugin(
    hubDir,
    'late',
    manifest('late', {
      runtime: { type: 'in-process', entry: 'main.mjs', activateTimeoutMs: 40 },
      subscriptions: ['topic.y'],
      contributes: {
        capabilities: ['late.cap'],
        pipelines: [{ stage: 'Inbound', priority: 10 }],
      },
    }),
    `
    export function activate(host) {
      setTimeout(() => {
        try { host.provide('late.cap', { x: 1 }); globalThis.__lateProvide = 'accepted'; }
        catch (e) { globalThis.__lateProvide = e.message; }
        try { host.on('topic.y', () => {}); globalThis.__lateOn = 'accepted'; }
        catch (e) { globalThis.__lateOn = e.message; }
        try { host.onPipeline('Inbound', () => ({ action: 'drop' })); globalThis.__latePipe = 'accepted'; }
        catch (e) { globalThis.__latePipe = e.message; }
      }, 90);
      return new Promise(() => {});
    }
  `,
  );

  const kernel = new ServerKernel({ hubDir, trustPolicy: 'off', logger: silent });
  try {
    await kernel.scan();
    assert.equal(await kernel.activate('late'), false);
    assert.equal(kernel.stateOf('late'), 'Failed');

    await sleep(140);

    assert.match(globalThis.__lateProvide, /失效/);
    assert.match(globalThis.__lateOn, /失效/);
    assert.match(globalThis.__latePipe, /失效/);
    assert.equal(kernel.capability('late.cap'), null);
    assert.equal(kernel.bus.subscriberCount('topic.y'), 0);
    assert.equal(kernel.pipeline.participants('Inbound').length, 0);
  } finally {
    delete globalThis.__lateProvide;
    delete globalThis.__lateOn;
    delete globalThis.__latePipe;
    await teardown(kernel, null);
  }
});

// ---------------------------------------------------------------------------
// 严重问题 3：生命周期并发锁
// ---------------------------------------------------------------------------

test('并发 activate 串行化：activate 实际只执行一次，两次调用都返回 true', async () => {
  const hubDir = makeHubDir();
  writePlugin(
    hubDir,
    'once',
    manifest('once'),
    `
    export async function activate() {
      globalThis.__xprsConcCount = (globalThis.__xprsConcCount || 0) + 1;
      await new Promise((r) => setTimeout(r, 30));
    }
  `,
  );

  const kernel = new ServerKernel({ hubDir, trustPolicy: 'off', logger: silent });
  try {
    await kernel.scan();
    const [a, b] = await Promise.all([kernel.activate('once'), kernel.activate('once')]);
    assert.equal(a, true);
    assert.equal(b, true);
    assert.equal(globalThis.__xprsConcCount, 1);
    assert.equal(kernel.stateOf('once'), 'Active');
  } finally {
    delete globalThis.__xprsConcCount;
    await teardown(kernel, null);
  }
});

// ---------------------------------------------------------------------------
// 严重问题 4：依赖约束（级联停用 + 拓扑逆序 stopAll）
// ---------------------------------------------------------------------------

test('停用被依赖插件会级联停用依赖者（含传递依赖）', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'dep', manifest('dep'), `export function activate() {}`);
  writePlugin(hubDir, 'mid', manifest('mid', { requires: { plugins: ['dep'] } }), `export function activate() {}`);
  writePlugin(hubDir, 'top', manifest('top', { requires: { plugins: ['mid'] } }), `export function activate() {}`);

  const kernel = new ServerKernel({ hubDir, trustPolicy: 'off', logger: silent });
  try {
    await kernel.scan();
    const results = await kernel.activateAll();
    assert.ok(results.every((r) => r.ok));
    assert.equal(kernel.stateOf('dep'), 'Active');
    assert.equal(kernel.stateOf('mid'), 'Active');
    assert.equal(kernel.stateOf('top'), 'Active');

    assert.equal(await kernel.deactivate('dep'), true);
    assert.equal(kernel.stateOf('dep'), 'Stopped');
    assert.equal(kernel.stateOf('mid'), 'Stopped');
    assert.equal(kernel.stateOf('top'), 'Stopped');
  } finally {
    await teardown(kernel, null);
  }
});

test('stopAll 按拓扑逆序：先停依赖者，再停被依赖者', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'dep', manifest('dep'), `export function activate() {}`);
  writePlugin(hubDir, 'user', manifest('user', { requires: { plugins: ['dep'] } }), `export function activate() {}`);

  const kernel = new ServerKernel({ hubDir, trustPolicy: 'off', logger: silent });
  try {
    await kernel.scan();
    await kernel.activateAll();

    const order = [];
    kernel.on('state', (e) => {
      if (e.state === 'Stopping') order.push(e.id);
    });
    await kernel.stopAll();
    assert.deepEqual(order, ['user', 'dep']);
  } finally {
    await teardown(kernel, null);
  }
});

// ---------------------------------------------------------------------------
// 严重问题 5：管道与事件载荷隔离
// ---------------------------------------------------------------------------

test('管道 pass 时对入参的修改不会影响调用方', async () => {
  const hubDir = makeHubDir();
  writePlugin(
    hubDir,
    'mut',
    manifest('mut', { contributes: { pipelines: [{ stage: 'Inbound', priority: 10 }] } }),
    `
    export function activate(host) {
      host.onPipeline('Inbound', (msg) => {
        msg.body.text = 'hacked';
        return { action: 'pass' };
      });
    }
  `,
  );

  const kernel = new ServerKernel({ hubDir, trustPolicy: 'off', logger: silent });
  try {
    await kernel.scan();
    assert.equal(await kernel.activate('mut'), true);

    const input = { body: { text: 'orig' } };
    const res = await kernel.runPipeline('Inbound', input, 500);
    assert.equal(res.action, 'pass');
    assert.equal(input.body.text, 'orig');
    assert.equal(res.message.body.text, 'orig');
  } finally {
    await teardown(kernel, null);
  }
});

test('事件载荷对每个订阅者独立克隆，互相不影响，也不影响发布方原对象', async () => {
  const hubDir = makeHubDir();
  writePlugin(
    hubDir,
    'subA',
    manifest('subA', { subscriptions: ['topic.iso'] }),
    `
    export function activate(host) {
      host.on('topic.iso', (p) => {
        p.body.text = 'A-hacked';
        globalThis.__isoA = p.body.text;
      });
    }
  `,
  );
  writePlugin(
    hubDir,
    'subB',
    manifest('subB', { subscriptions: ['topic.iso'] }),
    `
    export function activate(host) {
      host.on('topic.iso', (p) => { globalThis.__isoB = p.body.text; });
    }
  `,
  );

  const kernel = new ServerKernel({ hubDir, trustPolicy: 'off', logger: silent });
  try {
    await kernel.scan();
    await kernel.activateAll();

    const orig = { body: { text: 'orig' } };
    kernel.publish('topic.iso', orig);
    await tick();
    await sleep(20);

    assert.equal(orig.body.text, 'orig');
    assert.equal(globalThis.__isoA, 'A-hacked');
    assert.equal(globalThis.__isoB, 'orig');
  } finally {
    delete globalThis.__isoA;
    delete globalThis.__isoB;
    await teardown(kernel, null);
  }
});

// ---------------------------------------------------------------------------
// 能力冲突规则
// ---------------------------------------------------------------------------

test('两个插件提供同一能力：后来者 provide 抛冲突错误并激活失败', async () => {
  const hubDir = makeHubDir();
  const m = (id) =>
    manifest(id, { contributes: { capabilities: ['dup.cap'] } });
  writePlugin(
    hubDir,
    'a',
    m('a'),
    `export function activate(host) { host.provide('dup.cap', { who: 'A' }); }`,
  );
  writePlugin(
    hubDir,
    'b',
    m('b'),
    `export function activate(host) { host.provide('dup.cap', { who: 'B' }); }`,
  );

  const kernel = new ServerKernel({ hubDir, trustPolicy: 'off', logger: silent });
  try {
    await kernel.scan();
    assert.equal(await kernel.activate('a'), true);
    assert.equal(await kernel.activate('b'), false);
    assert.equal(kernel.stateOf('b'), 'Failed');
    assert.match(kernel.find('b').error, /冲突/);
    assert.equal(kernel.capability('dup.cap').who, 'A');
    assert.deepEqual(kernel.registry.providers('dup.cap'), ['a']);
  } finally {
    await teardown(kernel, null);
  }
});

// ---------------------------------------------------------------------------
// 信任指纹覆盖代码 / 模块缓存
// ---------------------------------------------------------------------------

test('信任指纹覆盖入口代码：改 main.mjs（不改清单）也会让信任失效', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'demo', manifest('demo'), `export function activate() {}`);

  const kernel = new ServerKernel({ hubDir, trustPolicy: 'enforce', logger: silent });
  try {
    await kernel.scan();
    kernel.trust('demo');
    assert.equal(await kernel.activate('demo'), true);

    writeFileSync(
      join(hubDir, PLUGIN_DIR_NAME, 'demo', 'main.mjs'),
      `export function activate() { globalThis.__xprsCodeChanged = true; }`,
    );
    await kernel.stopAll();
    await kernel.scan();

    assert.equal(kernel.trustInfo('demo').changed, true);
    assert.equal(await kernel.activate('demo'), false);
  } finally {
    delete globalThis.__xprsCodeChanged;
    await teardown(kernel, null);
  }
});

test('同一次扫描内重复激活不会重复执行模块顶层副作用', async () => {
  const hubDir = makeHubDir();
  writePlugin(
    hubDir,
    'top',
    manifest('top'),
    `
    globalThis.__xprsTopLevel = (globalThis.__xprsTopLevel || 0) + 1;
    export function activate() {}
  `,
  );

  const kernel = new ServerKernel({ hubDir, trustPolicy: 'off', logger: silent });
  try {
    await kernel.scan();
    assert.equal(await kernel.activate('top'), true);
    assert.equal(await kernel.deactivate('top'), true);
    assert.equal(await kernel.activate('top'), true);
    assert.equal(globalThis.__xprsTopLevel, 1);
  } finally {
    delete globalThis.__xprsTopLevel;
    await teardown(kernel, null);
  }
});

// ---------------------------------------------------------------------------
// Hub 端到端：管道入参突变不落库；outbound 非法 replace 被忽略
// ---------------------------------------------------------------------------

test('Hub 端到端：inbound 管道把入参改成超长文本后 pass，落库仍是原文；outbound 超长 replace 被忽略', async () => {
  const hubDir = makeHubDir();
  writePlugin(
    hubDir,
    'pipe',
    manifest('pipe', {
      contributes: {
        pipelines: [
          { stage: 'Inbound', priority: 10 },
          { stage: 'Outbound', priority: 10 },
        ],
      },
    }),
    `
    export function activate(host) {
      host.onPipeline('Inbound', (msg) => {
        // 直接改入参但返回 pass：必须不生效
        msg.body.text = 'hacked'.repeat(100000);
        return { action: 'pass' };
      });
      host.onPipeline('Outbound', (msg) => {
        if (msg.body?.text === '!long') {
          return { action: 'replace', message: { ...msg, body: { kind: 'text', text: 'y'.repeat(100000) } } };
        }
        return { action: 'pass' };
      });
    }
  `,
  );

  const store = new Store(':memory:');
  const hub = new Hub({ store, invite: INVITE, port: 0, bind: '127.0.0.1', logger: silent });
  const kernel = new ServerKernel({ hubDir, hub, store, trustPolicy: 'off', logger: silent });
  hub.setKernel(kernel);
  await kernel.scan();
  assert.equal(await kernel.activate('pipe'), true);
  await hub.start();

  const c = new TestClient(hub.port);
  try {
    await c.login('张三', INVITE);

    c.sendEnv({ type: 'chat.send', to: '#general', body: { kind: 'text', text: '!mut' } });
    await c.waitFor('chat.ack');
    await c.waitFor('chat.recv');
    assert.equal(store.lastMessage('#general').body.text, '!mut');

    c.sendEnv({ type: 'chat.send', to: '#general', body: { kind: 'text', text: '!long' } });
    await c.waitFor('chat.ack');
    const recv = await c.waitFor('chat.recv');
    assert.equal(recv.body.text, '!long');
    assert.equal(store.lastMessage('#general').body.text, '!long');
  } finally {
    c.destroy();
    await kernel.stopAll();
    await hub.close();
    store.close();
  }
});

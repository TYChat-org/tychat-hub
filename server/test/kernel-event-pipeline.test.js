import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { ServerEventBus } from '../kernel/event-bus.js';
import { ServerPipeline } from '../kernel/pipeline.js';
import { ServerKernel, PLUGIN_DIR_NAME } from '../kernel/kernel.js';

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const tick = () => new Promise((r) => setImmediate(r));

// ---------------------------------------------------------------------------
// EventBus
// ---------------------------------------------------------------------------

test('EventBus：发布是异步派发，只给订阅者', async () => {
  const bus = new ServerEventBus();
  const got = [];

  bus.on('p1', 'topic.a', (p) => got.push(`p1:${p.n}`));
  bus.on('p2', 'topic.a', (p) => got.push(`p2:${p.n}`));
  bus.on('p3', 'topic.b', (p) => got.push(`p3:${p.n}`));

  bus.publish('topic.a', { n: 1 });
  assert.equal(got.length, 0, 'publish 只入队，不立即派发');

  await tick();
  assert.equal(got.length, 2);
  assert.ok(got.includes('p1:1'));
  assert.ok(got.includes('p2:1'));

  bus.publish('topic.c', { n: 2 }); // 无人订阅
  await tick();
  assert.equal(got.length, 2);
});

test('EventBus：一个订阅者抛错不影响其它订阅者', async () => {
  const errors = [];
  const bus = new ServerEventBus({ logger: { error: (m) => errors.push(m) } });
  const got = [];

  bus.on('bad', 't', () => {
    throw new Error('boom');
  });
  bus.on('good', 't', () => got.push('ok'));

  bus.publish('t', {});
  await tick();

  assert.deepEqual(got, ['ok']);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /bad/);
});

test('EventBus：unsubscribePlugin 与 off 都能退订', async () => {
  const bus = new ServerEventBus();
  const got = [];
  bus.on('a', 't', () => got.push('a'));
  bus.on('b', 't', () => got.push('b'));

  bus.unsubscribePlugin('a');
  bus.publish('t', {});
  await tick();
  assert.deepEqual(got, ['b']);

  bus.off('b', 't');
  bus.publish('t', {});
  await tick();
  assert.deepEqual(got, ['b']);
  assert.equal(bus.subscriberCount('t'), 0);
});

test('EventBus：队列超限丢最旧并计数', () => {
  const bus = new ServerEventBus();
  const got = [];
  bus.on('a', 't', (p) => got.push(p));

  for (let i = 0; i < ServerEventBus.MAX_QUEUE + 10; i++) {
    bus.publish('t', i);
  }
  assert.equal(bus.dropped, 10);

  bus.flushNow();
  assert.equal(got.length, ServerEventBus.MAX_QUEUE);
  assert.equal(got[0], 10); // 最旧的 0..9 被丢了
});

// ---------------------------------------------------------------------------
// Pipeline
// ---------------------------------------------------------------------------

test('Pipeline：没有参与者时直接 pass', async () => {
  const pipeline = new ServerPipeline();
  const r = await pipeline.run('inbound', { body: { text: 'hi' } });
  assert.equal(r.action, 'pass');
  assert.deepEqual(r.message, { body: { text: 'hi' } });
});

test('Pipeline：按 priority 升序执行，pass 链继续', async () => {
  const pipeline = new ServerPipeline();
  const order = [];

  pipeline.register('b', 'inbound', 20, () => {
    order.push('b');
    return { action: 'pass' };
  });
  pipeline.register('a', 'inbound', 10, () => {
    order.push('a');
    return { action: 'pass' };
  });

  const r = await pipeline.run('inbound', {});
  assert.deepEqual(order, ['a', 'b']);
  assert.equal(r.action, 'pass');
});

test('Pipeline：drop 立即终止，后续插件不再被调用', async () => {
  const pipeline = new ServerPipeline();
  let afterCalled = false;

  pipeline.register('blocker', 'inbound', 10, () => ({ action: 'drop' }));
  pipeline.register('after', 'inbound', 20, () => {
    afterCalled = true;
    return { action: 'pass' };
  });

  const r = await pipeline.run('inbound', {});
  assert.equal(r.action, 'drop');
  assert.equal(r.decidedBy, 'blocker');
  assert.equal(afterCalled, false);
});

test('Pipeline：replace 替换后继续传给下一个插件', async () => {
  const pipeline = new ServerPipeline();
  let seenBySecond = null;

  pipeline.register('decorator', 'inbound', 10, (m) => ({
    action: 'replace',
    message: { body: { text: `${m.body.text}!` } },
  }));
  pipeline.register('observer', 'inbound', 20, (m) => {
    seenBySecond = m;
    return { action: 'pass' };
  });

  const r = await pipeline.run('inbound', { body: { text: 'hi' } });
  assert.equal(r.action, 'replace');
  assert.equal(r.message.body.text, 'hi!');
  assert.equal(seenBySecond.body.text, 'hi!');
});

test('Pipeline：超时按 pass 放行，不再询问后面的插件', async () => {
  const pipeline = new ServerPipeline();
  let afterCalled = false;

  pipeline.register('slow', 'inbound', 10, () => new Promise(() => {}));
  pipeline.register('after', 'inbound', 20, () => {
    afterCalled = true;
    return { action: 'drop' };
  });

  const started = Date.now();
  const r = await pipeline.run('inbound', { body: { text: 'x' } }, 30);
  const elapsed = Date.now() - started;

  assert.equal(r.action, 'pass');
  assert.equal(r.timedOut, true);
  assert.equal(afterCalled, false);
  assert.ok(elapsed >= 25 && elapsed < 500);
});

test('Pipeline：某插件抛异常只记日志，继续下一个', async () => {
  const logs = [];
  const pipeline = new ServerPipeline({ logger: { warn: (m) => logs.push(m) } });

  pipeline.register('bad', 'inbound', 10, () => {
    throw new Error('broken');
  });
  pipeline.register('good', 'inbound', 20, () => ({
    action: 'replace',
    message: { ok: true },
  }));

  const r = await pipeline.run('inbound', {});
  assert.equal(r.action, 'replace');
  assert.equal(r.message.ok, true);
  assert.equal(logs.length, 1);
});

test('Pipeline：unregisterPlugin 之后不再参与', async () => {
  const pipeline = new ServerPipeline();
  pipeline.register('a', 'inbound', 10, () => ({ action: 'drop' }));
  pipeline.unregisterPlugin('a');

  const r = await pipeline.run('inbound', {});
  assert.equal(r.action, 'pass');
});

// ---------------------------------------------------------------------------
// host.on / host.onPipeline 的声明校验
// ---------------------------------------------------------------------------

function makeHubDir() {
  const base = join(process.cwd(), 'build', 'tmp');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, 'xprs-s3-'));
}

function writePlugin(hubDir, id, m, code) {
  const dir = join(hubDir, PLUGIN_DIR_NAME, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'server-plugin.json'), JSON.stringify(m));
  writeFileSync(join(dir, 'main.mjs'), code);
}

test('host.on 未在 subscriptions 声明的主题抛错', async () => {
  const hubDir = makeHubDir();
  writePlugin(
    hubDir,
    'undeclared',
    {
      apiVersion: 1,
      id: 'undeclared',
      name: 'x',
      version: '1.0.0',
      runtime: { type: 'in-process', entry: 'main.mjs' },
    },
    `
    export function activate(host) {
      try {
        host.on('chat.message.stored', () => {});
        globalThis.__xprsUndeclared = 'no-error';
      } catch (e) {
        globalThis.__xprsUndeclared = e.message;
      }
    }
  `,
  );

  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: silent });
  await kernel.scan();
  await kernel.activate('undeclared');

  assert.match(globalThis.__xprsUndeclared, /subscriptions/);
  delete globalThis.__xprsUndeclared;
});

test('host.onPipeline 未在 contributes.pipelines 声明的阶段抛错', async () => {
  const hubDir = makeHubDir();
  writePlugin(
    hubDir,
    'nopipe',
    {
      apiVersion: 1,
      id: 'nopipe',
      name: 'x',
      version: '1.0.0',
      runtime: { type: 'in-process', entry: 'main.mjs' },
    },
    `
    export function activate(host) {
      try {
        host.onPipeline('inbound', () => ({ action: 'pass' }));
        globalThis.__xprsNoPipe = 'no-error';
      } catch (e) {
        globalThis.__xprsNoPipe = e.message;
      }
    }
  `,
  );

  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: silent });
  await kernel.scan();
  await kernel.activate('nopipe');

  assert.match(globalThis.__xprsNoPipe, /pipelines/);
  delete globalThis.__xprsNoPipe;
});

test('deactivate 会撤销事件订阅与管道', async () => {
  const hubDir = makeHubDir();
  writePlugin(
    hubDir,
    'revoke',
    {
      apiVersion: 1,
      id: 'revoke',
      name: 'x',
      version: '1.0.0',
      runtime: { type: 'in-process', entry: 'main.mjs' },
      subscriptions: ['chat.message.stored'],
      contributes: { pipelines: [{ stage: 'inbound', priority: 10 }] },
    },
    `
    export function activate(host) {
      host.on('chat.message.stored', () => { globalThis.__xprsRevokeEvent = true; });
      host.onPipeline('inbound', () => ({ action: 'drop' }));
    }
    export function deactivate() {}
  `,
  );

  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: silent });
  await kernel.scan();
  await kernel.activate('revoke');

  assert.equal(kernel.bus.subscriberCount('chat.message.stored'), 1);
  assert.equal(kernel.pipeline.participants('inbound').length, 1);

  await kernel.deactivate('revoke');

  assert.equal(kernel.bus.subscriberCount('chat.message.stored'), 0);
  assert.equal(kernel.pipeline.participants('inbound').length, 0);

  kernel.publish('chat.message.stored', {});
  await tick();
  assert.equal(globalThis.__xprsRevokeEvent, undefined);

  delete globalThis.__xprsRevokeEvent;
});

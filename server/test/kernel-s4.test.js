import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { ServerKernel, PLUGIN_DIR_NAME } from '../kernel/kernel.js';
import { runAdminCommand } from '../admin.js';

const silent = { debug() {}, info() {}, warn() {}, error() {} };

function makeHubDir() {
  const base = join(process.cwd(), 'build', 'tmp');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, 'xprs-s4-'));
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

function writePlugin(hubDir, folder, m, code = 'export function activate() {}\n') {
  const dir = join(hubDir, PLUGIN_DIR_NAME, folder);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'server-plugin.json'), JSON.stringify(m));
  writeFileSync(join(dir, 'main.mjs'), code);
  return dir;
}

const noTrust = { debug() {}, info() {}, warn() {}, error() {} };

// ---------------------------------------------------------------------------
// 信任（默认 trustPolicy = 'enforce'）
// ---------------------------------------------------------------------------

test('未信任的插件默认被拒绝激活；trust 后才可激活', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'demo', manifest('demo'));

  const kernel = new ServerKernel({ hubDir, logger: silent });
  await kernel.scan();

  const before = kernel.trustInfo('demo');
  assert.equal(before.trusted, false);
  assert.equal(before.changed, false);
  assert.ok(before.currentHash);

  assert.equal(await kernel.activate('demo'), false);
  assert.equal(kernel.stateOf('demo'), 'Armed');
  assert.match(kernel.find('demo').error, /未被信任/);

  kernel.trust('demo');
  assert.equal(kernel.trustInfo('demo').trusted, true);
  assert.equal(await kernel.activate('demo'), true);
  assert.equal(kernel.stateOf('demo'), 'Active');
});

test('清单改动后信任失效，需重新确认', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'demo', manifest('demo'));

  const kernel = new ServerKernel({ hubDir, logger: noTrust });
  await kernel.scan();
  kernel.trust('demo');
  assert.equal(await kernel.activate('demo'), true);

  // 改一个字节
  writePlugin(hubDir, 'demo', { ...manifest('demo'), description: '改了' });
  await kernel.stopAll();
  await kernel.scan();

  const ti = kernel.trustInfo('demo');
  assert.equal(ti.trusted, false);
  assert.equal(ti.changed, true);

  assert.equal(await kernel.activate('demo'), false);
  assert.match(kernel.find('demo').error, /变化/);

  kernel.trust('demo');
  assert.equal(await kernel.activate('demo'), true);
});

test('revokeTrust 之后再次被拒绝', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'demo', manifest('demo'));

  const kernel = new ServerKernel({ hubDir, logger: silent });
  await kernel.scan();
  kernel.trust('demo');
  assert.equal(await kernel.activate('demo'), true);

  await kernel.deactivate('demo');
  kernel.revokeTrust('demo');
  assert.equal(kernel.trustInfo('demo').trusted, false);
  assert.equal(await kernel.activate('demo'), false);
});

test('trustPolicy=warn 时未信任也能激活，只记警告', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'demo', manifest('demo'));

  const kernel = new ServerKernel({ hubDir, trustPolicy: 'warn', logger: silent });
  await kernel.scan();
  assert.equal(await kernel.activate('demo'), true);
});

// ---------------------------------------------------------------------------
// 能力注册表
// ---------------------------------------------------------------------------

test('激活时登记能力，停用时撤销', async () => {
  const hubDir = makeHubDir();
  writePlugin(
    hubDir,
    'cap',
    manifest('cap', { contributes: { capabilities: ['demo.svc', 'demo.extra'] } }),
  );

  const kernel = new ServerKernel({ hubDir, trustPolicy: 'off', logger: silent });
  await kernel.scan();
  await kernel.activate('cap');

  assert.equal(kernel.registry.has('demo.svc'), true);
  assert.deepEqual(kernel.registry.providers('demo.svc'), ['cap']);
  assert.ok(kernel.registry.names().includes('demo.extra'));

  await kernel.deactivate('cap');
  assert.equal(kernel.registry.has('demo.svc'), false);
});

test('host.capabilities() 返回当前已注册能力', async () => {
  const hubDir = makeHubDir();
  writePlugin(
    hubDir,
    'cap',
    manifest('cap', { contributes: { capabilities: ['demo.svc'] } }),
    `
    export function activate(host) {
      globalThis.__xprsS4Caps = host.capabilities();
    }
  `,
  );

  const kernel = new ServerKernel({ hubDir, trustPolicy: 'off', logger: silent });
  await kernel.scan();
  await kernel.activate('cap');

  assert.ok(globalThis.__xprsS4Caps.some((c) => c.name === 'demo.svc' && c.providers.includes('cap')));

  delete globalThis.__xprsS4Caps;
});

// ---------------------------------------------------------------------------
// 依赖检查
// ---------------------------------------------------------------------------

test('activateAll 按依赖顺序激活（b 依赖 a → a 先激活）', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'a', manifest('a'));
  writePlugin(hubDir, 'b', manifest('b', { requires: { plugins: ['a'] } }));

  const kernel = new ServerKernel({ hubDir, trustPolicy: 'off', logger: silent });
  await kernel.scan();

  const results = await kernel.activateAll();
  assert.equal(kernel.stateOf('a'), 'Active');
  assert.equal(kernel.stateOf('b'), 'Active');
  assert.deepEqual(results.map((r) => r.id).sort(), ['a', 'b']);
  assert.ok(results.every((r) => r.ok));
});

test('缺少依赖的插件被标记为 Failed', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'b', manifest('b', { requires: { plugins: ['nonexistent'] } }));

  const kernel = new ServerKernel({ hubDir, trustPolicy: 'off', logger: silent });
  await kernel.scan();

  const results = await kernel.activateAll();
  assert.equal(kernel.stateOf('b'), 'Failed');
  assert.match(kernel.find('b').error, /缺少依赖/);
  assert.deepEqual(results, [{ id: 'b', ok: false }]);
});

test('循环依赖的插件全部标记为 Failed', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'a', manifest('a', { requires: { plugins: ['b'] } }));
  writePlugin(hubDir, 'b', manifest('b', { requires: { plugins: ['a'] } }));

  const kernel = new ServerKernel({ hubDir, trustPolicy: 'off', logger: silent });
  await kernel.scan();

  const results = await kernel.activateAll();
  assert.equal(kernel.stateOf('a'), 'Failed');
  assert.equal(kernel.stateOf('b'), 'Failed');
  assert.ok(kernel.find('a').error.includes('循环依赖'));
  assert.deepEqual(results.map((r) => r.id).sort(), ['a', 'b']);
});

// ---------------------------------------------------------------------------
// 审计
// ---------------------------------------------------------------------------

test('越权调用写入审计记录并发出 audit 事件', async () => {
  const hubDir = makeHubDir();
  writePlugin(
    hubDir,
    'denied',
    manifest('denied'),
    `
    export function activate(host) {
      try { host.send('#general', 'x'); } catch {}
      try { host.store.listChannels(); } catch {}
    }
  `,
  );

  const kernel = new ServerKernel({ hubDir, trustPolicy: 'off', logger: silent });
  const events = [];
  kernel.on('audit', (e) => events.push(e));

  await kernel.scan();
  await kernel.activate('denied');

  const log = kernel.auditLog();
  assert.equal(log.length, 2);
  assert.equal(log[0].pluginId, 'denied');
  assert.equal(log[0].permission, 'chat.send');
  assert.equal(log[0].action, 'host.send');
  assert.equal(log[1].permission, 'storage.read');
  assert.equal(events.length, 2);
});

// ---------------------------------------------------------------------------
// 管理命令
// ---------------------------------------------------------------------------

test('控制台命令：plugins / trust / untrust', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'demo', manifest('demo'));

  const kernel = new ServerKernel({ hubDir, logger: silent });
  await kernel.scan();

  const listed = runAdminCommand(null, 'plugins', { kernel });
  assert.match(listed, /demo/);
  assert.match(listed, /未信任/);

  const trusted = runAdminCommand(null, 'trust demo', { kernel });
  assert.match(trusted, /已信任/);
  assert.equal(kernel.trustInfo('demo').trusted, true);

  const untrusted = runAdminCommand(null, 'untrust demo', { kernel });
  assert.match(untrusted, /撤销/);
  assert.equal(kernel.trustInfo('demo').trusted, false);
});

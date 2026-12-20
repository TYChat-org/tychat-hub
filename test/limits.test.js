// P2 §4.4 进程外插件资源配额：解析函数、runtime.limits 清单校验、超限终止→熔断→resetCircuit。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { ServerKernel, PLUGIN_DIR_NAME } from '../kernel/kernel.js';
import { parseTasklistMemoryKb, parseProcStatusVmRssKb } from '../kernel/process-host.js';

const silent = { debug() {}, info() {}, warn() {}, error() {} };

function makeHubDir() {
  const base = join(process.cwd(), 'build', 'tmp');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, 'xprs-limits-'));
}

function manifest(id, limits) {
  return {
    apiVersion: 1,
    id,
    name: id,
    version: '1.0.0',
    runtime: { type: 'process', entry: 'main.mjs', ...(limits !== undefined ? { limits } : {}) },
    permissions: [],
  };
}

function writePlugin(hubDir, id, m, code) {
  const dir = join(hubDir, PLUGIN_DIR_NAME, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'server-plugin.json'), JSON.stringify(m));
  writeFileSync(join(dir, 'main.mjs'), code);
  return dir;
}

function canSpawn() {
  try {
    const r = spawnSync(process.execPath, ['-e', '0'], { windowsHide: true, timeout: 5000 });
    return r.status === 0;
  } catch {
    return false;
  }
}

test('parseTasklistMemoryKb / parseProcStatusVmRssKb：解析内存输出', () => {
  assert.equal(parseTasklistMemoryKb('"node.exe","1234","Console","1","12,345 K"\r\n'), 12345);
  assert.equal(parseTasklistMemoryKb('INFO: No tasks are running which match the specified criteria.\r\n'), -1);
  assert.equal(parseTasklistMemoryKb(''), -1);
  assert.equal(parseProcStatusVmRssKb('Name:\tnode\nVmRSS:\t  2048 kB\n'), 2048);
  assert.equal(parseProcStatusVmRssKb('no such field'), -1);
});

test('runtime.limits：默认值、覆盖与非法校验', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'defs', manifest('defs'), 'export function activate() {}\n');
  writePlugin(hubDir, 'custom', manifest('custom', {
    memoryMb: 64, maxOutputBytes: 4096, maxLifetimeMs: 5000, maxTrips: 1, tripWindowMs: 60000, memoryPollMs: 500,
  }), 'export function activate() {}\n');
  writePlugin(hubDir, 'bad1', manifest('bad1', { memoryMb: -1 }), 'export function activate() {}\n');
  writePlugin(hubDir, 'bad2', manifest('bad2', { maxTrips: 0 }), 'export function activate() {}\n');
  writePlugin(hubDir, 'bad3', manifest('bad3', 'not-an-object'), 'export function activate() {}\n');
  writePlugin(hubDir, 'off', manifest('off', { memoryMb: 0 }), 'export function activate() {}\n');

  const kernel = new ServerKernel({ hubDir, logger: silent, trustPolicy: 'off' });
  const n = await kernel.scan();
  assert.equal(n, 3); // defs / custom / off
  const defs = kernel.find('defs').manifest.runtime.limits;
  assert.deepEqual(defs, {
    memoryMb: 1024, maxOutputBytes: 32 * 1024 * 1024, maxLifetimeMs: 0,
    maxTrips: 3, tripWindowMs: 300000, memoryPollMs: 2000,
  });
  const c = kernel.find('custom').manifest.runtime.limits;
  assert.equal(c.memoryMb, 64);
  assert.equal(c.maxOutputBytes, 4096);
  assert.equal(c.maxLifetimeMs, 5000);
  assert.equal(c.maxTrips, 1);
  assert.equal(c.tripWindowMs, 60000);
  assert.equal(c.memoryPollMs, 500);
  assert.equal(kernel.find('off').manifest.runtime.limits.memoryMb, 0);
  assert.equal(kernel.find('bad1'), null);
  assert.equal(kernel.find('bad2'), null);
  assert.equal(kernel.find('bad3'), null);
  assert.ok(kernel.rejections.length >= 3);
  assert.ok(JSON.stringify(kernel.rejections).includes('runtime.limits'));
});

test('进程外插件输出超限 → 终止并熔断（maxTrips=1），resetCircuit 恢复', async (t) => {
  if (!canSpawn()) {
    t.skip('当前环境不能 spawn 子进程');
    return;
  }
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'spam', manifest('spam', {
    memoryMb: 0, maxOutputBytes: 4096, maxTrips: 1, tripWindowMs: 60000, memoryPollMs: 60000,
  }), `
    import readline from 'node:readline';
    const write = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', (line) => {
      let msg; try { msg = JSON.parse(line); } catch { return; }
      if (msg.method === 'Hello') { write({ jsonrpc: '2.0', id: msg.id, result: { apiVersion: 1 } }); return; }
      if (msg.method === 'Activate') {
        for (let i = 0; i < 2000; i++) process.stdout.write('x'.repeat(80) + '\\n');
        return;
      }
    });
  `);
  const kernel = new ServerKernel({ hubDir, logger: silent, trustPolicy: 'off' });
  await kernel.scan();
  const ok = await kernel.activate('spam');
  assert.equal(ok, false); // Activate 等不到回包：超限被杀 → 激活失败
  const entry = kernel.find('spam');
  assert.equal(entry.state, 'Failed');
  assert.match(String(entry.error), /资源限制/);
  assert.equal(kernel.isCircuitBroken('spam'), true);
  assert.equal(await kernel.activate('spam'), false);
  assert.match(String(kernel.find('spam').error), /熔断/);
  assert.equal(kernel.resetCircuit('spam'), true);
  assert.equal(kernel.isCircuitBroken('spam'), false);
});

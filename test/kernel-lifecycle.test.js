import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { ServerKernel, PLUGIN_DIR_NAME } from '../kernel/kernel.js';

const silent = { debug() {}, info() {}, warn() {}, error() {} };

function makeHubDir() {
  const base = join(process.cwd(), 'build', 'tmp');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, 'xprs-s1-'));
}

function manifest(id, entry = 'main.mjs', extra = {}) {
  return {
    apiVersion: 1,
    id,
    name: id,
    version: '1.0.0',
    runtime: { type: 'in-process', entry },
    ...extra,
  };
}

/**
 * 写一个插件：清单 + 若干入口文件。
 * @param {string} hubDir
 * @param {string} folder
 * @param {object} m
 * @param {Record<string,string>} files
 */
function writePlugin(hubDir, folder, m, files = {}) {
  const dir = join(hubDir, PLUGIN_DIR_NAME, folder);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'server-plugin.json'), JSON.stringify(m));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

// ---------------------------------------------------------------------------

test('ESM 插件：activate(host) 被调用并进入 Active', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'demo', manifest('demo'), {
    'main.mjs': `
      export function activate(host) {
        globalThis.__xprsS1Demo = {
          id: host.plugin.id,
          name: host.plugin.name,
          hasLog: typeof host.log.info === 'function',
        };
      }
    `,
  });

  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: silent });
  await kernel.scan();
  assert.equal(kernel.stateOf('demo'), 'Validated');

  const ok = await kernel.activate('demo');
  assert.equal(ok, true);
  assert.equal(kernel.stateOf('demo'), 'Active');
  assert.deepEqual(globalThis.__xprsS1Demo, {
    id: 'demo',
    name: 'demo',
    hasLog: true,
  });

  delete globalThis.__xprsS1Demo;
});

test('CJS 插件（.cjs）同样可以激活', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'cjs', manifest('cjs', 'main.cjs'), {
    'main.cjs': `
      module.exports = {
        activate(host) {
          globalThis.__xprsS1Cjs = host.plugin.id;
        },
      };
    `,
  });

  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: silent });
  await kernel.scan();
  assert.equal(await kernel.activate('cjs'), true);
  assert.equal(kernel.stateOf('cjs'), 'Active');
  assert.equal(globalThis.__xprsS1Cjs, 'cjs');

  delete globalThis.__xprsS1Cjs;
});

test('activate 抛错只影响自己，不影响其它插件', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'a-broken', manifest('a-broken'), {
    'main.mjs': `
      export function activate() { throw new Error('boom'); }
    `,
  });
  writePlugin(hubDir, 'b-ok', manifest('b-ok'), {
    'main.mjs': `
      export function activate(host) { globalThis.__xprsS1Ok = host.plugin.id; }
    `,
  });

  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: silent });
  await kernel.scan();

  const results = await kernel.activateAll();
  assert.deepEqual(results, [
    { id: 'a-broken', ok: false },
    { id: 'b-ok', ok: true },
  ]);
  assert.equal(kernel.stateOf('a-broken'), 'Failed');
  assert.match(kernel.find('a-broken').error, /boom/);
  assert.equal(kernel.stateOf('b-ok'), 'Active');
  assert.equal(globalThis.__xprsS1Ok, 'b-ok');

  delete globalThis.__xprsS1Ok;
});

test('activate 超时 → Failed，原因写死超时', async () => {
  const hubDir = makeHubDir();
  writePlugin(
    hubDir,
    'slow',
    manifest('slow', 'main.mjs', { runtime: { type: 'in-process', entry: 'main.mjs', activateTimeoutMs: 60 } }),
    {
      'main.mjs': `
        export function activate() { return new Promise(() => {}); }
      `,
    },
  );

  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: silent });
  await kernel.scan();

  const started = Date.now();
  assert.equal(await kernel.activate('slow'), false);
  const elapsed = Date.now() - started;

  assert.equal(kernel.stateOf('slow'), 'Failed');
  assert.match(kernel.find('slow').error, /超时/);
  assert.ok(elapsed >= 40, `应在超时后才返回（实际 ${elapsed}ms）`);
});

test('模块未导出 activate 被标记为 Failed', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'noact', manifest('noact'), {
    'main.mjs': `export const something = 1;`,
  });

  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: silent });
  await kernel.scan();

  assert.equal(await kernel.activate('noact'), false);
  assert.equal(kernel.stateOf('noact'), 'Failed');
  assert.match(kernel.find('noact').error, /activate/);
});

test('deactivate() 被调用，状态进入 Stopped', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'life', manifest('life'), {
    'main.mjs': `
      export function activate() { globalThis.__xprsS1Life = 'active'; }
      export function deactivate() { globalThis.__xprsS1Life = 'stopped'; }
    `,
  });

  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: silent });
  await kernel.scan();
  await kernel.activate('life');

  assert.equal(globalThis.__xprsS1Life, 'active');
  assert.equal(await kernel.deactivate('life'), true);
  assert.equal(kernel.stateOf('life'), 'Stopped');
  assert.equal(globalThis.__xprsS1Life, 'stopped');

  delete globalThis.__xprsS1Life;
});

test('deactivate 抛错也会被强制标记为 Stopped', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'badstop', manifest('badstop'), {
    'main.mjs': `
      export function activate() {}
      export function deactivate() { throw new Error('stop failed'); }
    `,
  });

  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: silent });
  await kernel.scan();
  await kernel.activate('badstop');

  assert.equal(await kernel.deactivate('badstop'), true);
  assert.equal(kernel.stateOf('badstop'), 'Stopped');
});

test('状态事件按生命周期顺序发出', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'seq', manifest('seq'), {
    'main.mjs': `export function activate() {}`,
  });

  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: silent });
  await kernel.scan();

  const seen = [];
  kernel.on('state', (e) => seen.push(`${e.id}:${e.state}`));

  await kernel.activate('seq');
  await kernel.deactivate('seq');

  assert.deepEqual(seen, [
    'seq:Armed',
    'seq:Starting',
    'seq:Active',
    'seq:Stopping',
    'seq:Stopped',
  ]);
});

test('激活未知插件返回 false 且不抛错', async () => {
  const hubDir = makeHubDir();
  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: silent });

  assert.equal(await kernel.activate('nope'), false);
});

test('重复激活幂等且不会二次调用 activate', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'once', manifest('once'), {
    'main.mjs': `
      export function activate() { globalThis.__xprsS1Count = (globalThis.__xprsS1Count || 0) + 1; }
    `,
  });

  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: silent });
  await kernel.scan();
  await kernel.activate('once');
  await kernel.activate('once');

  assert.equal(globalThis.__xprsS1Count, 1);
  delete globalThis.__xprsS1Count;
});

test('scan 会先停用已激活插件再重新扫描', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'rescan', manifest('rescan'), {
    'main.mjs': `
      export function activate() { globalThis.__xprsS1Rescan = 'active'; }
      export function deactivate() { globalThis.__xprsS1Rescan = 'stopped'; }
    `,
  });

  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: silent });
  await kernel.scan();
  await kernel.activate('rescan');
  assert.equal(kernel.stateOf('rescan'), 'Active');

  // 运行中直接重扫会被拒绝（避免清空注册表），需显式 force 或先 stopAll
  await assert.rejects(() => kernel.scan(), /正在运行/);
  await kernel.scan({ force: true });
  assert.equal(globalThis.__xprsS1Rescan, 'stopped');
  assert.equal(kernel.stateOf('rescan'), 'Validated');

  delete globalThis.__xprsS1Rescan;
});

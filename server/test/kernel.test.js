import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { ServerKernel, PLUGIN_DIR_NAME } from '../kernel/kernel.js';
import { SERVER_API_VERSION, parseManifestFile, validateManifest } from '../kernel/manifest.js';

/** 在 build/tmp 下建一个临时 Hub 目录 */
function makeHubDir() {
  const base = join(process.cwd(), 'build', 'tmp');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, 'xprs-'));
}

function tilde(id = 'demo') {
  return {
    apiVersion: 1,
    id,
    name: '演示插件',
    version: '1.0.0',
    runtime: { type: 'in-process', entry: 'main.js' },
  };
}

/**
 * 写一个插件目录。
 * @param {string} hubDir
 * @param {string} folder
 * @param {object} manifest
 * @param {{writeManifest?: boolean, writeEntry?: boolean}} [opts]
 */
function writePlugin(hubDir, folder, manifest, opts = {}) {
  const { writeManifest = true, writeEntry = true } = opts;
  const dir = join(hubDir, PLUGIN_DIR_NAME, folder);
  mkdirSync(dir, { recursive: true });

  if (writeManifest) {
    writeFileSync(join(dir, 'server-plugin.json'), JSON.stringify(manifest));
  }
  if (writeEntry && manifest?.runtime?.entry) {
    const entry = join(dir, manifest.runtime.entry);
    mkdirSync(dirname(entry), { recursive: true });
    writeFileSync(entry, 'export function activate() {}\n');
  }
  return dir;
}

// ---------------------------------------------------------------------------

test('目录不存在时扫描返回 0', async () => {
  const hubDir = makeHubDir();
  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: { debug(){}, info(){}, warn(){}, error(){} } });
  assert.equal(await kernel.scan(), 0);
  assert.equal(kernel.count, 0);
  assert.deepEqual(kernel.rejections, []);
});

test('合法插件被登记为 Validated', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'hello', {
    ...tilde('hello'),
    permissions: ['chat.send', 'storage.read'],
    subscriptions: ['chat.message.stored'],
    contributes: {
      capabilities: ['hello.demo'],
      pipelines: [{ stage: 'inbound', priority: 50 }],
    },
  });

  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: { debug(){}, info(){}, warn(){}, error(){} } });
  assert.equal(await kernel.scan(), 1);

  const entry = kernel.find('hello');
  assert.ok(entry);
  assert.equal(entry.state, 'Validated');
  assert.equal(entry.manifest.id, 'hello');
  assert.equal(entry.manifest.runtime.entry, 'main.js');
  assert.equal(entry.manifest.runtime.activateTimeoutMs, 5000);
  assert.deepEqual(entry.manifest.permissions, ['chat.send', 'storage.read']);
  assert.deepEqual(entry.manifest.contributes.capabilities, ['hello.demo']);
  assert.deepEqual(entry.manifest.contributes.pipelines, [{ stage: 'inbound', priority: 50 }]);
  assert.equal(kernel.stateOf('hello'), 'Validated');
});

test('缺少 apiVersion 被拒绝', async () => {
  const hubDir = makeHubDir();
  const m = tilde('a');
  delete m.apiVersion;
  writePlugin(hubDir, 'a', m);

  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: { debug(){}, info(){}, warn(){}, error(){} } });
  assert.equal(await kernel.scan(), 0);
  assert.equal(kernel.rejections.length, 1);
  assert.match(kernel.rejections[0].reason, /apiVersion/);
});

test('apiVersion 高于内核支持版本被拒绝', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'future', { ...tilde('future'), apiVersion: SERVER_API_VERSION + 1 });

  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: { debug(){}, info(){}, warn(){}, error(){} } });
  assert.equal(await kernel.scan(), 0);
  assert.match(kernel.rejections[0].reason, /apiVersion/);
});

test('entry 越出插件目录被拒绝', async () => {
  const hubDir = makeHubDir();
  const m = tilde('evil');
  m.runtime.entry = '../outside.js';
  writePlugin(hubDir, 'evil', m, { writeEntry: false });

  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: { debug(){}, info(){}, warn(){}, error(){} } });
  assert.equal(await kernel.scan(), 0);
  assert.match(kernel.rejections[0].reason, /entry/);
});

test('entry 文件不存在被拒绝', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'missing', tilde('missing'), { writeEntry: false });

  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: { debug(){}, info(){}, warn(){}, error(){} } });
  assert.equal(await kernel.scan(), 0);
  assert.match(kernel.rejections[0].reason, /entry/);
});

test('非法 JSON 被拒绝', async () => {
  const hubDir = makeHubDir();
  const dir = join(hubDir, PLUGIN_DIR_NAME, 'broken');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'server-plugin.json'), '{not json');

  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: { debug(){}, info(){}, warn(){}, error(){} } });
  assert.equal(await kernel.scan(), 0);
  assert.match(kernel.rejections[0].reason, /JSON/);
});

test('缺少 server-plugin.json 被拒绝', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'nomanifest', tilde('nomanifest'), { writeManifest: false });

  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: { debug(){}, info(){}, warn(){}, error(){} } });
  assert.equal(await kernel.scan(), 0);
  assert.match(kernel.rejections[0].reason, /server-plugin\.json/);
});

test('重复 id 只保留先扫描到的', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'a', tilde('same'));
  writePlugin(hubDir, 'b', tilde('same'));

  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: { debug(){}, info(){}, warn(){}, error(){} } });
  assert.equal(await kernel.scan(), 1);
  assert.equal(kernel.rejections.length, 1);
  assert.match(kernel.rejections[0].reason, /重复/);
});

test('_disabled_ 前缀与隐藏目录被跳过', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, '_disabled_hello', tilde('hello'));
  writePlugin(hubDir, '.hidden', tilde('hidden'));
  writePlugin(hubDir, 'ok', tilde('ok'));

  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: { debug(){}, info(){}, warn(){}, error(){} } });
  assert.equal(await kernel.scan(), 1);
  assert.ok(kernel.find('ok'));
  assert.equal(kernel.rejections.length, 0);
});

test('未知权限只警告不拒绝', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'warn', { ...tilde('warn'), permissions: ['chat.send', 'unknown.perm'] });

  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: { debug(){}, info(){}, warn(){}, error(){} } });
  assert.equal(await kernel.scan(), 1);

  const entry = kernel.find('warn');
  assert.deepEqual(entry.manifest.permissions, ['chat.send']);
  assert.equal(entry.warnings.length, 1);
  assert.match(entry.warnings[0], /unknown\.perm/);
});

test('非法 pipeline stage 被拒绝', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'badpipe', {
    ...tilde('badpipe'),
    contributes: { pipelines: [{ stage: 'sideways', priority: 1 }] },
  });

  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: { debug(){}, info(){}, warn(){}, error(){} } });
  assert.equal(await kernel.scan(), 0);
  assert.match(kernel.rejections[0].reason, /stage/);
});

test('不支持的 runtime.type 被拒绝', async () => {
  const hubDir = makeHubDir();
  const m = tilde('proc');
  m.runtime = { type: 'process', entry: 'main.js' };
  writePlugin(hubDir, 'proc', m);

  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: { debug(){}, info(){}, warn(){}, error(){} } });
  assert.equal(await kernel.scan(), 0);
  assert.match(kernel.rejections[0].reason, /runtime\.type/);
});

test('扫描发出 scanned 事件', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'ok', tilde('ok'));
  writePlugin(hubDir, 'bad', { ...tilde('bad'), apiVersion: 99 });

  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: { debug(){}, info(){}, warn(){}, error(){} } });
  /** @type {object[]} */
  const events = [];
  kernel.on('scanned', (e) => events.push(e));

  await kernel.scan();
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { valid: 1, rejected: 1 });
});

test('validateManifest 直接校验也遵循同样规则', async () => {
  const hubDir = makeHubDir();
  const dir = join(hubDir, PLUGIN_DIR_NAME, 'direct');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'main.js'), '');

  const result = validateManifest(tilde('direct'), dir);
  assert.equal(result.valid, true);
  assert.deepEqual(result.errors, []);
});

test('parseManifestFile 对不存在的目录给出明确原因', async () => {
  const result = parseManifestFile(join(process.cwd(), 'build', 'tmp', 'does-not-exist'));
  assert.equal(result.valid, false);
  assert.match(result.errors[0], /server-plugin\.json/);
});

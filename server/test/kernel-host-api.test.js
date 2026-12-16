import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { ServerKernel, PLUGIN_DIR_NAME } from '../kernel/kernel.js';
import { Store } from '../store.js';
import { Hub } from '../hub.js';

const silent = { debug() {}, info() {}, warn() {}, error() {} };

function makeHubDir() {
  const base = join(process.cwd(), 'build', 'tmp');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, 'xprs-s2-'));
}

function manifest(id, permissions = []) {
  return {
    apiVersion: 1,
    id,
    name: id,
    version: '1.0.0',
    runtime: { type: 'in-process', entry: 'main.mjs' },
    permissions,
  };
}

function writePlugin(hubDir, id, m, code) {
  const dir = join(hubDir, PLUGIN_DIR_NAME, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'server-plugin.json'), JSON.stringify(m));
  writeFileSync(join(dir, 'main.mjs'), code);
  return dir;
}

function makeHub() {
  const store = new Store(':memory:');
  const hub = new Hub({ store, invite: 'TEST', logger: silent });
  return { store, hub };
}

// ---------------------------------------------------------------------------

test('host.info() 反映 Hub 的公开信息', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'info', manifest('info'), `
    export function activate(host) { globalThis.__xprsInfo = host.info(); }
  `);

  const { store, hub } = makeHub();
  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, hub, store, logger: silent });
  await kernel.scan();
  assert.equal(await kernel.activate('info'), true);

  assert.deepEqual(globalThis.__xprsInfo, {
    serverId: hub.serverId,
    port: hub.port,
    name: hub.serverName,
    onlineCount: 0,
    dataDir: null,
  });

  delete globalThis.__xprsInfo;
});

test('host.send() 以系统身份发消息（需要 chat.send）', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'sender', manifest('sender', ['chat.send']), `
    export function activate(host) {
      globalThis.__xprsSend = host.send('#general', '来自插件');
    }
  `);

  const { store, hub } = makeHub();
  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, hub, store, logger: silent });
  await kernel.scan();
  assert.equal(await kernel.activate('sender'), true);

  const res = globalThis.__xprsSend;
  assert.ok(res && typeof res.id === 'string');
  assert.ok(res.seq > 0);

  const last = store.lastMessage('#general');
  assert.equal(last.from, 'system');
  assert.equal(last.body.text, '来自插件');

  delete globalThis.__xprsSend;
});

test('未声明 chat.send 时 host.send 抛 PERMISSION_DENIED', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'denied', manifest('denied'), `
    export function activate(host) {
      try {
        host.send('#general', 'nope');
        globalThis.__xprsDenied = 'no-error';
      } catch (e) {
        globalThis.__xprsDenied = e.code;
      }
    }
  `);

  const { store, hub } = makeHub();
  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, hub, store, logger: silent });
  await kernel.scan();
  await kernel.activate('denied');

  assert.equal(globalThis.__xprsDenied, 'PERMISSION_DENIED');
  assert.equal(store.maxSeq(), 0); // 越权调用没有产生任何消息

  delete globalThis.__xprsDenied;
});

test('host.store 只读查询需要 storage.read，缺权限时拒绝', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'denied-store', manifest('denied-store'), `
    export function activate(host) {
      try {
        host.store.listChannels();
        globalThis.__xprsStoreDenied = 'no-error';
      } catch (e) {
        globalThis.__xprsStoreDenied = e.code;
      }
    }
  `);

  const { store, hub } = makeHub();
  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, hub, store, logger: silent });
  await kernel.scan();
  await kernel.activate('denied-store');

  assert.equal(globalThis.__xprsStoreDenied, 'PERMISSION_DENIED');

  delete globalThis.__xprsStoreDenied;
});

test('声明 storage.read 后可读取频道与成员', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'reader', manifest('reader', ['storage.read']), `
    export function activate(host) {
      globalThis.__xprsChannels = host.store.listChannels();
      globalThis.__xprsMembers = host.store.listMembers('#general');
      globalThis.__xprsChannel = host.store.getChannel('#general');
    }
  `);

  const { store, hub } = makeHub();
  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, hub, store, logger: silent });
  await kernel.scan();
  await kernel.activate('reader');

  assert.ok(Array.isArray(globalThis.__xprsChannels));
  assert.ok(globalThis.__xprsChannels.some((c) => c.id === '#general'));
  assert.ok(Array.isArray(globalThis.__xprsMembers));
  assert.equal(globalThis.__xprsChannel.id, '#general');

  delete globalThis.__xprsChannels;
  delete globalThis.__xprsMembers;
  delete globalThis.__xprsChannel;
});

test('config.get/set 读写并持久化到磁盘', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'cfg', manifest('cfg', ['config.read', 'config.write']), `
    export function activate(host) {
      host.config.set('greeting', 'hello');
      globalThis.__xprsCfg = host.config.get('greeting');
    }
  `);

  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: silent });
  await kernel.scan();
  await kernel.activate('cfg');
  assert.equal(globalThis.__xprsCfg, 'hello');
  delete globalThis.__xprsCfg;

  // 重新创建一个内核读同一个 hubDir：配置应已落盘
  writePlugin(hubDir, 'cfg2', {
    ...manifest('cfg2', ['config.read']),
    // cfg2 读的是自己的配置，这里改为验证文件存在即可
  }, `
    export function activate() {}
  `);
  const kernel2 = new ServerKernel({ trustPolicy: 'off', hubDir, logger: silent });
  await kernel2.scan();
  await kernel2.activate('cfg2');

  // 直接检查持久化文件
  const fs = await import('node:fs');
  const file = join(hubDir, PLUGIN_DIR_NAME, '.config', 'cfg.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.greeting, 'hello');
});

test('未声明 config.write 时 config.set 抛 PERMISSION_DENIED', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'cfgdenied', manifest('cfgdenied', ['config.read']), `
    export function activate(host) {
      try {
        host.config.set('a', 1);
        globalThis.__xprsCfgDenied = 'no-error';
      } catch (e) {
        globalThis.__xprsCfgDenied = e.code;
      }
    }
  `);

  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: silent });
  await kernel.scan();
  await kernel.activate('cfgdenied');

  assert.equal(globalThis.__xprsCfgDenied, 'PERMISSION_DENIED');
  delete globalThis.__xprsCfgDenied;
});

test('host.log 写入注入的 logger 且带插件前缀', async () => {
  const hubDir = makeHubDir();
  const lines = [];
  const logger = {
    debug: (m) => lines.push(['debug', m]),
    info: (m) => lines.push(['info', m]),
    warn: (m) => lines.push(['warn', m]),
    error: (m) => lines.push(['error', m]),
  };

  writePlugin(hubDir, 'loggerdemo', manifest('loggerdemo'), `
    export function activate(host) {
      host.log.info('hello');
      host.log.warn('careful');
    }
  `);

  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger });
  await kernel.scan();
  await kernel.activate('loggerdemo');

  assert.ok(lines.some(([lvl, m]) => lvl === 'info' && m.includes('[plugin:loggerdemo] hello')));
  assert.ok(lines.some(([lvl, m]) => lvl === 'warn' && m.includes('[plugin:loggerdemo] careful')));
});

test('未接入 Store 时 host.store 给出明确错误', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'nostore', manifest('nostore', ['storage.read']), `
    export function activate(host) {
      try {
        host.store.listChannels();
        globalThis.__xprsNoStore = 'no-error';
      } catch (e) {
        globalThis.__xprsNoStore = e.message;
      }
    }
  `);

  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: silent }); // 不传 hub/store
  await kernel.scan();
  await kernel.activate('nostore');

  assert.match(globalThis.__xprsNoStore, /未接入 Store/);
  delete globalThis.__xprsNoStore;
});

test('主内核的 permissions 声明为空时 host.send 会抛错且 activate 仍成功（插件自行捕获）', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'selfcatch', manifest('selfcatch'), `
    export function activate(host) {
      globalThis.__xprsSelfCatch = false;
      try { host.send('#general', 'x'); } catch (e) {
        globalThis.__xprsSelfCatch = e instanceof Error;
      }
    }
  `);

  const { store, hub } = makeHub();
  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, hub, store, logger: silent });
  await kernel.scan();
  assert.equal(await kernel.activate('selfcatch'), true);

  assert.equal(globalThis.__xprsSelfCatch, true);
  delete globalThis.__xprsSelfCatch;
});

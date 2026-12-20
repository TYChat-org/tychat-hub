import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import http from 'node:http';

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
  writePlugin(hubDir, 'sender', manifest('sender', ['ChatSend']), `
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
  writePlugin(hubDir, 'reader', manifest('reader', ['StorageRead']), `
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
  writePlugin(hubDir, 'cfg', manifest('cfg', ['ConfigRead', 'ConfigWrite']), `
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
    ...manifest('cfg2', ['ConfigRead']),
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
  writePlugin(hubDir, 'cfgdenied', manifest('cfgdenied', ['ConfigRead']), `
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
  writePlugin(hubDir, 'nostore', manifest('nostore', ['StorageRead']), `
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

function httpGetJson(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
      let data = '';
      res.on('data', (c) => {
        data += c;
      });
      res.on('end', () => {
        let body = null;
        try {
          body = JSON.parse(data);
        } catch {
          /* 非 JSON */
        }
        resolve({ status: res.statusCode, body });
      });
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('timeout')));
  });
}

test('host.sendTo / host.broadcast 调用 Hub 并返回送达数；缺 ChatSend 被拒并审计', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'notifier', manifest('notifier', ['ChatSend']), `
    export function activate(host) {
      globalThis.__xprsNotify = {
        to: host.sendTo('u_target', { type: 'chat.recv', body: { kind: 'text', text: 'hi' }, via: 'notifier' }),
        all: host.broadcast({ type: 'chat.recv', body: { kind: 'text', text: 'all' } }),
      };
    }
  `);
  writePlugin(hubDir, 'nochat', manifest('nochat'), `
    export function activate(host) {
      try { host.sendTo('u_x', { body: {} }); globalThis.__xprsNoChat = 'no-error'; }
      catch (e) { globalThis.__xprsNoChat = e.code + ':' + e.permission; }
    }
  `);

  const calls = [];
  const stubHub = {
    sendToUser(userId, env) {
      calls.push({ kind: 'to', userId, env });
      return 1;
    },
    broadcast(env) {
      calls.push({ kind: 'all', env });
      return 2;
    },
  };
  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, hub: stubHub, logger: silent });
  await kernel.scan();
  assert.equal(await kernel.activate('notifier'), true);
  assert.equal(await kernel.activate('nochat'), true);

  assert.deepEqual(globalThis.__xprsNotify, { to: 1, all: 2 });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].kind, 'to');
  assert.equal(calls[0].userId, 'u_target');
  assert.equal(calls[0].env.type, 'chat.recv');
  assert.equal(calls[0].env.to, 'u_target');
  assert.equal(calls[0].env.from, 'server');
  assert.equal(calls[0].env.body.text, 'hi');
  assert.equal(calls[0].env.via, 'notifier');
  assert.equal(calls[1].kind, 'all');
  assert.equal(calls[1].env.type, 'chat.recv');

  assert.equal(globalThis.__xprsNoChat, 'PERMISSION_DENIED:ChatSend');
  const audit = kernel.auditLog();
  assert.ok(audit.some((a) => a.pluginId === 'nochat' && a.action === 'host.sendTo' && a.permission === 'ChatSend'));
  delete globalThis.__xprsNotify;
  delete globalThis.__xprsNoChat;
});

test('host.store.appendMessage / ensureTable 可用；非法表名被拒；缺权限审计', async () => {
  const hubDir = makeHubDir();
  const store = new Store(':memory:');
  writePlugin(hubDir, 'writer', manifest('writer', ['StorageWrite']), `
    export function activate(host) {
      host.store.ensureTable('plugin_writer_kv', [{ name: 'k', type: 'TEXT' }, { name: 'v', type: 'TEXT' }]);
      host.store.ensureTable('plugin_writer_kv', [{ name: 'k', type: 'TEXT' }, { name: 'v', type: 'TEXT' }]);
      const r = host.store.appendMessage({ id: 'svc_1', channel: '#general', text: '来自插件', via: 'writer' });
      globalThis.__xprsAppend = r;
      try { host.store.ensureTable('users', [{ name: 'id', type: 'TEXT' }]); globalThis.__xprsBadTable = 'no-error'; }
      catch (e) { globalThis.__xprsBadTable = e.message; }
    }
  `);
  writePlugin(hubDir, 'noswrite', manifest('noswrite'), `
    export function activate(host) {
      try { host.store.appendMessage({ channel: '#general', text: 'x' }); globalThis.__xprsNoWrite = 'no-error'; }
      catch (e) { globalThis.__xprsNoWrite = e.code + ':' + e.permission; }
    }
  `);
  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, store, logger: silent });
  await kernel.scan();
  assert.equal(await kernel.activate('writer'), true);
  assert.equal(await kernel.activate('noswrite'), true);

  assert.equal(globalThis.__xprsAppend.duplicate, false);
  assert.ok(globalThis.__xprsAppend.seq >= 1);
  assert.equal(globalThis.__xprsAppend.message.via, 'writer');
  const page = store.messagesAfter('#general', 0, 10);
  assert.equal(page.msgs[0].id, 'svc_1');
  assert.equal(page.msgs[0].body.text, '来自插件');
  assert.equal(page.msgs[0].via, 'writer');
  assert.ok(globalThis.__xprsBadTable.includes('plugin_'));

  assert.equal(globalThis.__xprsNoWrite, 'PERMISSION_DENIED:StorageWrite');
  assert.ok(kernel.auditLog().some((a) => a.pluginId === 'noswrite' && a.action === 'host.store.appendMessage'));
  delete globalThis.__xprsAppend;
  delete globalThis.__xprsBadTable;
  delete globalThis.__xprsNoWrite;
});

test('host.http.route 注册路由与 token 鉴权（401/200/404）；缺 NetListen 审计', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'web', manifest('web', ['NetListen']), `
    export function activate(host) {
      host.http.route('GET', '/hello', (req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
      globalThis.__xprsWeb = { ready: host.http.ready(), token: host.http.token };
    }
  `);
  writePlugin(hubDir, 'noweb', manifest('noweb'), `
    export function activate(host) {
      try { host.http.route('GET', '/x', () => {}); globalThis.__xprsNoRoute = 'no-error'; }
      catch (e) { globalThis.__xprsNoRoute = e.code + ':' + e.permission; }
    }
  `);
  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: silent });
  await kernel.scan();
  assert.equal(await kernel.activate('web'), true);
  assert.equal(await kernel.activate('noweb'), true);

  const token = globalThis.__xprsWeb.token;
  const port = await globalThis.__xprsWeb.ready;
  assert.ok(port > 0);

  assert.equal((await httpGetJson(port, '/hello')).status, 401);
  const ok = await httpGetJson(port, '/hello', { 'x-xpr-token': token });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { ok: true });
  const bearer = await httpGetJson(port, '/hello', { authorization: `Bearer ${token}` });
  assert.equal(bearer.status, 200);
  assert.equal((await httpGetJson(port, '/nope', { 'x-xpr-token': token })).status, 404);

  assert.equal(globalThis.__xprsNoRoute, 'PERMISSION_DENIED:NetListen');
  assert.ok(kernel.auditLog().some((a) => a.pluginId === 'noweb' && a.action === 'host.http.route'));
  await kernel.closeHttp();
  delete globalThis.__xprsWeb;
  delete globalThis.__xprsNoRoute;
});

test('contributes.configuration：默认值/类型校验/模板/落盘；非法与重复字段忽略', async () => {
  const hubDir = makeHubDir();
  const m = manifest('cfg', ['ConfigRead', 'ConfigWrite']);
  m.contributes = {
    configuration: {
      fields: [
        { key: 'mode', type: 'enum', options: ['fast', 'safe'], default: 'fast' },
        { key: 'limit', type: 'int', default: 10 },
        { key: 'enabled', type: 'bool', default: true },
        { key: 'apiKey', type: 'string', secret: true },
        { key: 'dup', type: 'hash' },
        { key: 'bad key!', type: 'string' },
        { key: 'mode', type: 'string' },
      ],
    },
  };
  writePlugin(hubDir, 'cfg', m, `
    export function activate(host) {
      const out = {};
      out.modeDefault = host.config.get('mode');
      try { host.config.set('mode', 'slow'); out.badMode = 'no-error'; } catch (e) { out.badMode = e.message; }
      host.config.set('mode', 'safe');
      out.modeAfterSet = host.config.get('mode');
      out.limitDefault = host.config.get('limit');
      try { host.config.set('limit', 'x'); out.badInt = 'no-error'; } catch (e) { out.badInt = e.message; }
      host.config.set('limit', 5);
      out.limitAfterSet = host.config.get('limit');
      try { host.config.set('enabled', 'yes'); out.badBool = 'no-error'; } catch (e) { out.badBool = e.message; }
      host.config.set('enabled', true);
      out.boolAfterSet = host.config.get('enabled');
      try { host.config.set('apiKey', 123); out.badSecret = 'no-error'; } catch (e) { out.badSecret = e.message; }
      host.config.set('apiKey', 'sk-123');
      out.secretAfterSet = host.config.get('apiKey');
      try { host.config.set('dup', 1); out.badDup = 'no-error'; } catch (e) { out.badDup = e.message; }
      host.config.set('dup', 'ok');
      out.dupAfterSet = host.config.get('dup');
      host.config.set('otherFree', 123);
      out.free = host.config.get('otherFree');
      out.template = host.config.template();
      globalThis.__xprsCfg = out;
    }
  `);

  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, logger: silent });
  await kernel.scan();
  assert.equal(await kernel.activate('cfg'), true);

  const o = globalThis.__xprsCfg;
  assert.equal(o.modeDefault, 'fast');
  assert.match(o.badMode, /mode/);
  assert.match(o.badMode, /fast/);
  assert.match(o.badMode, /safe/);
  assert.equal(o.modeAfterSet, 'safe');
  assert.equal(o.limitDefault, 10);
  assert.match(o.badInt, /limit/);
  assert.match(o.badInt, /整数/);
  assert.equal(o.limitAfterSet, 5);
  assert.match(o.badBool, /布尔/);
  assert.equal(o.boolAfterSet, true);
  assert.match(o.badSecret, /字符串/);
  assert.equal(o.secretAfterSet, 'sk-123');
  assert.match(o.badDup, /字符串/);
  assert.equal(o.dupAfterSet, 'ok');
  assert.equal(o.free, 123);
  assert.deepEqual(o.template, { mode: 'fast', limit: 10, enabled: true, apiKey: '', dup: '' });

  const saved = JSON.parse(
    readFileSync(join(hubDir, 'ServerExPlugin', '.config', 'cfg.json'), 'utf8'),
  );
  assert.equal(saved.mode, 'safe');
  assert.equal(saved.limit, 5);
  assert.equal(saved.enabled, true);
  assert.equal(saved.apiKey, 'sk-123');
  assert.equal(saved.otherFree, 123);
  delete globalThis.__xprsCfg;
});

// ---------------------------------------------------------------------------
// host.schedule（P2 §4.3）
// ---------------------------------------------------------------------------

test('host.schedule：进程内定时任务触发、payload/count 与停用清理', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'sched', manifest('sched'), `
    export function activate(host) {
      globalThis.__schedCalls = 0;
      globalThis.__schedLast = null;
      globalThis.__schedId = host.schedule('tick', (payload, meta) => {
        globalThis.__schedCalls += 1;
        globalThis.__schedLast = { payload, count: meta.count, id: meta.id, name: meta.name };
      }, 1000, { payload: { x: 1 }, id: 'main' });
    }
  `);
  const { store, hub } = makeHub();
  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, hub, store, logger: silent });
  await kernel.scan();
  assert.equal(await kernel.activate('sched'), true);
  assert.equal(globalThis.__schedId, 'main');
  await new Promise((r) => setTimeout(r, 1250));
  assert.ok(globalThis.__schedCalls >= 1);
  assert.equal(globalThis.__schedLast.payload.x, 1);
  assert.equal(globalThis.__schedLast.name, 'tick');
  assert.equal(globalThis.__schedLast.id, 'main');
  assert.ok(globalThis.__schedLast.count >= 1);
  await kernel.deactivate('sched');
  const calls = globalThis.__schedCalls;
  await new Promise((r) => setTimeout(r, 1150));
  assert.equal(globalThis.__schedCalls, calls);
  delete globalThis.__schedCalls;
  delete globalThis.__schedLast;
  delete globalThis.__schedId;
});

test('host.schedule：参数校验、每插件上限 32 与 once 一次性', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'schedcheck', manifest('schedcheck'), `
    export function activate(host) {
      globalThis.__schedErrs = [];
      const tryIt = (fn) => { try { fn(); } catch (e) { globalThis.__schedErrs.push(e.message); } };
      tryIt(() => host.schedule('bad name!', () => {}, 1000));      // 非法 name
      tryIt(() => host.schedule('fast', () => {}, 500));           // interval < 1000
      tryIt(() => host.schedule('notfn', 'x', 1000));              // handler 不是函数
      globalThis.__schedOnceCalls = 0;
      host.schedule('once', () => { globalThis.__schedOnceCalls += 1; }, 1000, { once: true, id: 'o1' });
      let ok = 0;
      for (let i = 0; i < 33; i++) {
        try { host.schedule('ok' + i, () => {}, 60000); ok += 1; } catch (e) { globalThis.__schedErrs.push(e.message); }
      }
      globalThis.__schedOk = ok;
    }
  `);
  const { store, hub } = makeHub();
  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, hub, store, logger: silent });
  await kernel.scan();
  assert.equal(await kernel.activate('schedcheck'), true);
  assert.equal(globalThis.__schedOk, 31); // 32 个上限含一次性任务 once
  assert.ok(globalThis.__schedErrs.some((m) => m.includes('name')));
  assert.ok(globalThis.__schedErrs.some((m) => m.includes('intervalMs')));
  assert.ok(globalThis.__schedErrs.some((m) => m.includes('handler')));
  assert.ok(globalThis.__schedErrs.some((m) => m.includes('最多')));
  await new Promise((r) => setTimeout(r, 1250));
  assert.equal(globalThis.__schedOnceCalls, 1);
  await kernel.deactivate('schedcheck');
  delete globalThis.__schedErrs;
  delete globalThis.__schedOk;
  delete globalThis.__schedOnceCalls;
});

test('auditQuery：越权审计落盘到 dataDir/audit/audit.jsonl，重启内核后仍可查', async () => {
  const hubDir = makeHubDir();
  const dataDir = makeHubDir();
  writePlugin(hubDir, 'denied', manifest('denied'), `
    export function activate(host) {
      for (let i = 0; i < 3; i++) { try { host.send('#general', 'x'); } catch (e) { /* PERMISSION_DENIED 预期 */ } }
    }
  `);
  const { store, hub } = makeHub();
  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, hub, store, dataDir, logger: silent });
  await kernel.scan();
  assert.equal(await kernel.activate('denied'), true);
  assert.equal(kernel.auditPersisted, true);
  const recent = kernel.auditQuery({ limit: 2 });
  assert.equal(recent.length, 2);
  assert.equal(recent[1].pluginId, 'denied');
  assert.equal(recent[1].action, 'host.send');
  assert.equal(recent[1].permission, 'ChatSend');
  const file = join(dataDir, 'audit', 'audit.jsonl');
  assert.ok(existsSync(file));

  // 新内核（模拟重启）：内存环为空，但 auditQuery 从落盘读回历史
  const kernel2 = new ServerKernel({ trustPolicy: 'off', hubDir, hub, store, dataDir, logger: silent });
  assert.equal(kernel2.auditLog().length, 0);
  const hist = kernel2.auditQuery({ pluginId: 'denied', limit: 50 });
  assert.ok(hist.length >= 3);
  assert.equal(hist[hist.length - 1].permission, 'ChatSend');
});

test('host.send 第三参数 card：消息 body.card 落库/回带（只读卡片）', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'cardsend', manifest('cardsend', ['ChatSend']), `
    export function activate(host) {
      globalThis.__cardRes = host.send('#general', '卡片正文', {
        title: '卡片标题', body: '卡片说明', fields: [{ label: '状态', value: '正常' }],
      });
    }
  `);
  const { store, hub } = makeHub();
  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, hub, store, logger: silent });
  await kernel.scan();
  assert.equal(await kernel.activate('cardsend'), true);
  const res = globalThis.__cardRes;
  assert.ok(res && res.id);
  const row = store.getMessage(res.id); // 原始行：body 是 JSON 字符串
  const body = JSON.parse(row.body);
  assert.equal(body.text, '卡片正文');
  assert.equal(body.card.title, '卡片标题');
  assert.equal(body.card.plugin, 'cardsend'); // host.send 自动补发送方插件 id
  assert.equal(body.card.body, '卡片说明');
  assert.equal(body.card.fields[0].label, '状态');
  assert.equal(body.card.fields[0].value, '正常');
  delete globalThis.__cardRes;
});

test('host.send 不带 card 时不产生 body.card', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'cardnone', manifest('cardnone', ['ChatSend']), `
    export function activate(host) {
      globalThis.__cardNone = host.send('#general', '纯文本');
    }
  `);
  const { store, hub } = makeHub();
  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, hub, store, logger: silent });
  await kernel.scan();
  assert.equal(await kernel.activate('cardnone'), true);
  const row = store.getMessage(globalThis.__cardNone.id);
  assert.equal(JSON.parse(row.body).card, undefined);
  delete globalThis.__cardNone;
});

test('host.send 第四参数 decor：body.decor 落库/回带（角标/折叠/链接预览）', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'decor', manifest('decor', ['ChatSend']), `
    export function activate(host) {
      globalThis.__decorRes = host.send('#general', '装饰正文', null, {
        badges: [{ text: '已翻译' }, { text: '重要' }],
        fold: { title: '展开详情', text: '隐藏细节' },
        linkPreview: { url: 'https://example.com/a', title: '示例链接', description: '链接说明' },
      });
    }
  `);
  const { store, hub } = makeHub();
  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, hub, store, logger: silent });
  await kernel.scan();
  assert.equal(await kernel.activate('decor'), true);
  const res = globalThis.__decorRes;
  assert.ok(res && res.id);
  const body = JSON.parse(store.getMessage(res.id).body);
  assert.equal(body.text, '装饰正文');
  assert.equal(body.card, undefined);
  assert.equal(body.decor.badges.length, 2);
  assert.equal(body.decor.badges[0].text, '已翻译');
  assert.equal(body.decor.fold.title, '展开详情');
  assert.equal(body.decor.fold.text, '隐藏细节');
  assert.equal(body.decor.linkPreview.url, 'https://example.com/a');
  assert.equal(body.decor.linkPreview.title, '示例链接');
  assert.equal(body.decor.linkPreview.description, '链接说明');
  delete globalThis.__decorRes;
});

test('host.sendTo/broadcast 自动为卡片补 plugin 字段（已填则不覆盖）', async () => {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'cardcast', manifest('cardcast', ['ChatSend']), `
    export function activate(host) {
      host.sendTo('u_peer', { body: { kind: 'text', text: '私聊卡片', card: { title: 'A' } } });
      host.broadcast({ body: { kind: 'text', text: '广播卡片', card: { title: 'B', plugin: 'explicit' } } });
    }
  `);
  const { store, hub } = makeHub();
  const sent = [];
  hub.sendToUser = (uid, env) => { sent.push(env); return 1; };
  hub.broadcast = (env) => { sent.push(env); return 1; };
  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, hub, store, logger: silent });
  await kernel.scan();
  assert.equal(await kernel.activate('cardcast'), true);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].body.card.plugin, 'cardcast'); // 自动补发送方 id
  assert.equal(sent[1].body.card.plugin, 'explicit'); // 插件已填 → 保留
  assert.equal(sent[0].body.text, '私聊卡片');
  assert.equal(sent[1].body.text, '广播卡片');
});

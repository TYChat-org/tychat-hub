import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { Hub } from '../hub.js';
import { Store } from '../store.js';
import { ServerKernel, PLUGIN_DIR_NAME } from '../kernel/kernel.js';
import { TestClient } from './helpers/test-client.js';
import { ERR } from '../constants.js';

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const INVITE = 'TEST123';

function makeHubDir() {
  const base = join(process.cwd(), 'build', 'tmp');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, 'xprs-bot-'));
}

function writePlugin(hubDir, id, manifest, code) {
  const dir = join(hubDir, PLUGIN_DIR_NAME, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'server-plugin.json'), JSON.stringify(manifest));
  writeFileSync(join(dir, 'main.mjs'), code);
}

/**
 * 启动「Hub + XPR-Server 内核 + 一个机器人插件」。
 * @param {object} manifest
 * @param {string} code
 */
async function setup(manifest, code) {
  const hubDir = makeHubDir();
  writePlugin(hubDir, 'bot', manifest, code);

  const store = new Store(':memory:');
  const hub = new Hub({ store, invite: INVITE, port: 0, logger: silent });
  const kernel = new ServerKernel({ trustPolicy: 'off', hubDir, hub, store, logger: silent });
  hub.setKernel(kernel);

  await kernel.scan();
  const activated = await kernel.activate('bot');
  await hub.start();

  return { hubDir, store, hub, kernel, activated };
}

async function teardown(ctx) {
  await ctx.kernel.stopAll();
  await ctx.hub.close();
  ctx.store.close();
}

/** 等下一个满足条件的 chat.recv（会跳过不匹配的） */
async function recvWhere(client, pred, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error('等待匹配的 chat.recv 超时');
    const env = await client.waitFor('chat.recv', left);
    if (pred(env)) return env;
  }
}

// ---------------------------------------------------------------------------
// inbound 管道：!ping → pong（host.send + drop 原消息）
// ---------------------------------------------------------------------------

test('inbound 管道：!ping 被机器人换成 pong，原消息不落库', async () => {
  const ctx = await setup(
    {
      apiVersion: 1,
      id: 'bot',
      name: 'pingpong',
      version: '1.0.0',
      runtime: { type: 'in-process', entry: 'main.mjs' },
      permissions: ['chat.send'],
      contributes: { pipelines: [{ stage: 'inbound', priority: 10 }] },
    },
    `
    export function activate(host) {
      host.onPipeline('inbound', (msg) => {
        if (msg.body?.kind === 'text' && msg.body.text === '!ping') {
          host.send(msg.channel, 'pong');
          return { action: 'drop' };
        }
        return { action: 'pass' };
      });
    }
  `,
  );

  assert.equal(ctx.activated, true);
  const c = new TestClient(ctx.hub.port);
  try {
    await c.login('张三', INVITE);
    c.sendEnv({ type: 'chat.send', to: '#general', body: { kind: 'text', text: '!ping' } });

    const recv = await recvWhere(c, (e) => e.body?.text === 'pong');
    assert.equal(recv.from, 'system');

    // 原消息被 drop：库里最后一条是 pong，不是 !ping
    const last = ctx.store.lastMessage('#general');
    assert.equal(last.body.text, 'pong');
    assert.equal(last.from, 'system');
  } finally {
    c.destroy();
    await teardown(ctx);
  }
});

test('inbound 管道 drop 时给发送方回错误', async () => {
  const ctx = await setup(
    {
      apiVersion: 1,
      id: 'bot',
      name: 'blocker',
      version: '1.0.0',
      runtime: { type: 'in-process', entry: 'main.mjs' },
      contributes: { pipelines: [{ stage: 'inbound', priority: 10 }] },
    },
    `
    export function activate(host) {
      host.onPipeline('inbound', (msg) => {
        if (msg.body?.text === '!blocked') return { action: 'drop' };
        return { action: 'pass' };
      });
    }
  `,
  );

  const c = new TestClient(ctx.hub.port);
  try {
    await c.login('李四', INVITE);
    c.sendEnv({ type: 'chat.send', to: '#general', body: { kind: 'text', text: '!blocked' } });

    const err = await c.waitFor('error');
    assert.equal(err.body.code, ERR.BAD_FRAME);
    assert.match(err.body.message, /插件拦截/);
    assert.equal(ctx.store.maxSeq(), 0);
  } finally {
    c.destroy();
    await teardown(ctx);
  }
});

// ---------------------------------------------------------------------------
// 事件：订阅 chat.message.stored，收到后主动发消息
// ---------------------------------------------------------------------------

test('事件：!echo hi → stored 事件触发机器人回 echo: hi', async () => {
  const ctx = await setup(
    {
      apiVersion: 1,
      id: 'bot',
      name: 'echo',
      version: '1.0.0',
      runtime: { type: 'in-process', entry: 'main.mjs' },
      permissions: ['chat.send'],
      subscriptions: ['chat.message.stored'],
    },
    `
    export function activate(host) {
      host.on('chat.message.stored', (msg) => {
        if (msg.body?.kind === 'text' && msg.body.text === '!echo hi') {
          host.send(msg.to, 'echo: hi');
        }
      });
    }
  `,
  );

  const c = new TestClient(ctx.hub.port);
  try {
    await c.login('王五', INVITE);
    c.sendEnv({ type: 'chat.send', to: '#general', body: { kind: 'text', text: '!echo hi' } });

    // 先收 ack，再收原始消息，再收机器人回复
    const reply = await recvWhere(c, (e) => e.body?.text === 'echo: hi');
    assert.equal(reply.from, 'system');
    assert.equal(ctx.store.lastMessage('#general').body.text, 'echo: hi');
  } finally {
    c.destroy();
    await teardown(ctx);
  }
});

// ---------------------------------------------------------------------------
// outbound 管道：改写广播给所有人的内容
// ---------------------------------------------------------------------------

test('outbound 管道：!upper hello 广播变成 HELLO', async () => {
  const ctx = await setup(
    {
      apiVersion: 1,
      id: 'bot',
      name: 'upper',
      version: '1.0.0',
      runtime: { type: 'in-process', entry: 'main.mjs' },
      contributes: { pipelines: [{ stage: 'outbound', priority: 10 }] },
    },
    `
    export function activate(host) {
      host.onPipeline('outbound', (msg) => {
        if (msg.body?.kind === 'text' && msg.body.text.startsWith('!upper ')) {
          return {
            action: 'replace',
            message: {
              ...msg,
              body: { kind: 'text', text: msg.body.text.slice(7).toUpperCase() },
            },
          };
        }
        return { action: 'pass' };
      });
    }
  `,
  );

  const c = new TestClient(ctx.hub.port);
  try {
    await c.login('赵六', INVITE);
    c.sendEnv({ type: 'chat.send', to: '#general', body: { kind: 'text', text: '!upper hello' } });

    const recv = await recvWhere(c, (e) => e.body?.text === 'HELLO');
    assert.equal(recv.body.text, 'HELLO');
    assert.ok(recv.from); // 仍然是发送者发出的消息

    // 落库时仍是原文（outbound 发生在落库之后）
    assert.equal(ctx.store.lastMessage('#general').body.text, '!upper hello');
  } finally {
    c.destroy();
    await teardown(ctx);
  }
});

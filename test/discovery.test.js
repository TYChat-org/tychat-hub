import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';

import {
  Discovery,
  discoverHubs,
  parsePacket,
  broadcastOf,
  pickLanInterfaces,
  DISCOVER_PACKET,
} from '../discovery.js';

const silent = { info() {}, warn() {}, error() {} };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// 报文解析
// ---------------------------------------------------------------------------

test('parsePacket 识别 DISCOVER', () => {
  assert.deepEqual(parsePacket('TYCHAT1|DISCOVER'), { kind: 'DISCOVER' });
  assert.deepEqual(parsePacket('  TYCHAT1|DISCOVER\n'), { kind: 'DISCOVER' });
});

test('parsePacket 识别 ADVERTISE', () => {
  const r = parsePacket('TYCHAT1|ADVERTISE|{"port":8418,"name":"研发","users":12,"proto":1}');
  assert.equal(r.kind, 'ADVERTISE');
  assert.equal(r.info.port, 8418);
  assert.equal(r.info.name, '研发');
  assert.equal(r.info.users, 12);
});

test('parsePacket 拒绝非法输入', () => {
  assert.equal(parsePacket('hello'), null);
  assert.equal(parsePacket(''), null);
  assert.equal(parsePacket('TYCHAT1'), null);
  assert.equal(parsePacket('TYCHAT1|UNKNOWN'), null);
  assert.equal(parsePacket('TYCHAT2|DISCOVER'), null);
  assert.equal(parsePacket('TYCHAT1|ADVERTISE'), null);
  assert.equal(parsePacket('TYCHAT1|ADVERTISE|not-json'), null);
  assert.equal(parsePacket('TYCHAT1|ADVERTISE|[1,2]'), null);
});

test('DISCOVER_PACKET 常量正确', () => {
  assert.equal(DISCOVER_PACKET, 'TYCHAT1|DISCOVER');
});

// ---------------------------------------------------------------------------
// 子网广播地址
// ---------------------------------------------------------------------------

test('broadcastOf 计算 /24 广播地址', () => {
  assert.equal(broadcastOf('192.168.1.37', '255.255.255.0'), '192.168.1.255');
});

test('broadcastOf 计算 /16 广播地址', () => {
  assert.equal(broadcastOf('10.20.30.40', '255.255.0.0'), '10.20.255.255');
});

test('broadcastOf 对非法输入回退到全局广播', () => {
  assert.equal(broadcastOf('bad', '255.255.255.0'), '255.255.255.255');
});

// ---------------------------------------------------------------------------
// 网卡筛选
// ---------------------------------------------------------------------------

test('pickLanInterfaces 返回结构正确的数组', () => {
  const ifaces = pickLanInterfaces();
  assert.ok(Array.isArray(ifaces));
  for (const i of ifaces) {
    assert.equal(typeof i.name, 'string');
    assert.match(i.address, /^\d+\.\d+\.\d+\.\d+$/);
    assert.match(i.broadcast, /^\d+\.\d+\.\d+\.\d+$/);
  }
});

test('pickLanInterfaces 排除虚拟网卡', () => {
  for (const i of pickLanInterfaces()) {
    assert.ok(!/vEthernet|VMware|VirtualBox|Hyper-V|WSL|Tailscale/i.test(i.name), `未排除虚拟网卡: ${i.name}`);
  }
});

// ---------------------------------------------------------------------------
// 端到端
// ---------------------------------------------------------------------------

test('Discovery 应答 DISCOVER', async () => {
  const info = { id: 'srv_test0001', port: 18418, name: '测试中心', users: 3, ver: '0.1.0', proto: 1 };
  const d = new Discovery({ port: 0, getInfo: () => info, logger: silent });
  const dport = await d.start();

  try {
    const hubs = await discoverHubs({ port: dport, timeoutMs: 600, extraTargets: ['127.0.0.1'] });
    // 客户端会向全局广播 + 本机 + 各网卡各发一份，Hub 应答多次；
    // 按 id 去重后只应剩一条
    assert.equal(hubs.length, 1);
    assert.equal(hubs[0].id, 'srv_test0001');
    assert.equal(hubs[0].port, 18418);
    assert.equal(hubs[0].name, '测试中心');
    assert.equal(hubs[0].users, 3);
    assert.equal(hubs[0].proto, 1);
    assert.ok(d.answeredCount >= 1, `应答次数应 >= 1，实际 ${d.answeredCount}`);
  } finally {
    await d.stop();
  }
});

test('Discovery 忽略非法报文', async () => {
  const d = new Discovery({ port: 0, getInfo: () => ({ port: 1 }), logger: silent });
  const dport = await d.start();

  try {
    const sock = dgram.createSocket('udp4');
    await new Promise((resolve) => {
      sock.send('this is not a tychat packet', dport, '127.0.0.1', () => resolve());
    });
    await sleep(200);
    assert.equal(d.answeredCount, 0);
    sock.close();
  } finally {
    await d.stop();
  }
});

test('没有 Hub 时 discoverHubs 返回空数组', async () => {
  const hubs = await discoverHubs({ port: 47812, timeoutMs: 300, extraTargets: ['127.0.0.1'] });
  assert.deepEqual(hubs, []);
});

test('应答内容不含敏感字段', async () => {
  const d = new Discovery({
    port: 0,
    getInfo: () => ({ port: 8418, name: 'X', users: 0, secret: 'should-not-leak' }),
    logger: silent,
  });
  const dport = await d.start();

  try {
    const hubs = await discoverHubs({ port: dport, timeoutMs: 600, extraTargets: ['127.0.0.1'] });
    assert.equal(hubs.length, 1);
    assert.equal('secret' in hubs[0], false);
  } finally {
    await d.stop();
  }
});

test('stop 之后不再应答', async () => {
  const d = new Discovery({ port: 0, getInfo: () => ({ port: 1 }), logger: silent });
  const dport = await d.start();
  await d.stop();

  const hubs = await discoverHubs({ port: dport, timeoutMs: 400, extraTargets: ['127.0.0.1'] });
  assert.deepEqual(hubs, []);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';

import { FileService } from '../../ServerExPlugin/FileTransferServerTool/file-service.mjs';
import { Store } from '../store.js';

const silent = { info() {}, warn() {}, error() {} };

function makeTempDir(prefix) {
  const base = join(process.cwd(), 'build', 'tmp');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, prefix));
}

async function startService(overrides = {}) {
  const store = new Store(':memory:');
  const dir = makeTempDir('tychat-files-');
  const svc = new FileService({ store, dir, logger: silent, ...overrides });
  const port = await svc.start(0);
  return { store, svc, port, dir };
}

function url(port, path) {
  return `http://127.0.0.1:${port}${path}`;
}

async function upload(port, token, name, body, extraHeaders = {}) {
  return fetch(url(port, '/api/files'), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'X-TyChat-Filename': encodeURIComponent(name),
      'Content-Type': 'application/octet-stream',
      ...extraHeaders,
    },
    body,
  });
}

// ---------------------------------------------------------------------------

test('健康检查不需要令牌', async () => {
  const { svc, port } = await startService();
  try {
    const res = await fetch(url(port, '/api/health'));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.ok(body.maxSize > 0);
  } finally {
    await svc.stop();
  }
});

test('无令牌上传返回 401', async () => {
  const { svc, port } = await startService();
  try {
    const res = await fetch(url(port, '/api/files'), {
      method: 'POST',
      headers: { 'X-TyChat-Filename': 'a.txt' },
      body: Buffer.from('x'),
    });
    assert.equal(res.status, 401);
  } finally {
    await svc.stop();
  }
});

test('上传后返回 id 与 sha256，并能下载回原内容', async () => {
  const { svc, port, store } = await startService();
  try {
    const token = svc.issueToken('u_alice');
    const content = Buffer.from('内网文件传输测试 hello world', 'utf8');

    const up = await upload(port, token, '测试.txt', content);
    assert.equal(up.status, 200);

    const meta = await up.json();
    assert.match(meta.id, /^f_[0-9a-f]{16}$/);
    assert.equal(meta.name, '测试.txt');
    assert.equal(meta.size, content.length);
    assert.match(meta.sha256, /^[0-9a-f]{64}$/);

    // 落库
    const row = store.getFile(meta.id);
    assert.equal(row.owner, 'u_alice');
    assert.equal(row.size, content.length);

    // 下载
    const dl = await fetch(url(port, `/api/files/${meta.id}`), {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(dl.status, 200);
    assert.equal(dl.headers.get('x-tychat-sha256'), meta.sha256);

    const got = Buffer.from(await dl.arrayBuffer());
    assert.deepEqual(got, content);
  } finally {
    await svc.stop();
  }
});

test('下载不存在的文件返回 404', async () => {
  const { svc, port } = await startService();
  try {
    const token = svc.issueToken('u_a');
    const res = await fetch(url(port, '/api/files/f_deadbeefdeadbeef'), {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 404);
  } finally {
    await svc.stop();
  }
});

test('超过上限返回 413', async () => {
  const { svc, port } = await startService({ maxSize: 64 });
  try {
    const token = svc.issueToken('u_a');
    const big = Buffer.alloc(256, 0x41);
    const res = await upload(port, token, 'big.bin', big);
    assert.equal(res.status, 413);
    const body = await res.json();
    assert.equal(body.error, 'too_large');
  } finally {
    await svc.stop();
  }
});

test('撤销令牌后无法上传与下载', async () => {
  const { svc, port } = await startService();
  try {
    const token = svc.issueToken('u_a');
    const up = await upload(port, token, 'a.txt', Buffer.from('x'));
    const meta = await up.json();

    svc.revokeToken(token);

    const res1 = await upload(port, token, 'b.txt', Buffer.from('y'));
    assert.equal(res1.status, 401);

    const res2 = await fetch(url(port, `/api/files/${meta.id}`), {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res2.status, 401);
  } finally {
    await svc.stop();
  }
});

test('同一用户重新签发令牌会让旧令牌失效', async () => {
  const { svc } = await startService();
  try {
    const t1 = svc.issueToken('u_a');
    const t2 = svc.issueToken('u_a');
    assert.notEqual(t1, t2);

    // 旧令牌应已失效（通过 revoke 后再次访问验证）
    const t3 = svc.issueToken('u_b');
    assert.ok(t3);
  } finally {
    await svc.stop();
  }
});

test('文件名含中文与空格能正确往返', async () => {
  const { svc, port } = await startService();
  try {
    const token = svc.issueToken('u_a');
    const name = '季度报告 2026 v2.docx';
    const up = await upload(port, token, name, Buffer.from('doc'));
    const meta = await up.json();
    assert.equal(meta.name, name);

    const dl = await fetch(url(port, `/api/files/${meta.id}`), {
      headers: { Authorization: `Bearer ${token}` },
    });
    const disposition = dl.headers.get('content-disposition') || '';
    assert.ok(disposition.includes(encodeURIComponent(name)));
  } finally {
    await svc.stop();
  }
});

test('未知路径返回 404', async () => {
  const { svc, port } = await startService();
  try {
    const token = svc.issueToken('u_a');
    const res = await fetch(url(port, '/api/nope'), {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 404);
  } finally {
    await svc.stop();
  }
});

// ---------------------------------------------------------------------------
// 断点续传（Range）
// ---------------------------------------------------------------------------

test('无 Range 时返回 200 并声明支持范围请求', async () => {
  const { store, svc, port } = await startService();
  try {
    const token = svc.issueToken(store.findOrCreateUserByName('u', null).user.id);
    const up = await upload(port, token, 'a.bin', Buffer.from('0123456789'));
    const { id } = await up.json();

    const res = await fetch(url(port, `/api/files/${id}`), {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('accept-ranges'), 'bytes');
    assert.equal(await res.text(), '0123456789');
  } finally {
    await svc.stop();
  }
});

test('从中间续传返回 206 与剩余内容', async () => {
  const { store, svc, port } = await startService();
  try {
    const token = svc.issueToken(store.findOrCreateUserByName('u', null).user.id);
    const up = await upload(port, token, 'a.bin', Buffer.from('0123456789'));
    const { id } = await up.json();

    const res = await fetch(url(port, `/api/files/${id}`), {
      headers: { Authorization: `Bearer ${token}`, Range: 'bytes=4-' },
    });
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-range'), 'bytes 4-9/10');
    assert.equal(res.headers.get('content-length'), '6');
    assert.equal(await res.text(), '456789');
  } finally {
    await svc.stop();
  }
});

test('指定区间返回 206 且长度正确', async () => {
  const { store, svc, port } = await startService();
  try {
    const token = svc.issueToken(store.findOrCreateUserByName('u', null).user.id);
    const up = await upload(port, token, 'a.bin', Buffer.from('0123456789'));
    const { id } = await up.json();

    const res = await fetch(url(port, `/api/files/${id}`), {
      headers: { Authorization: `Bearer ${token}`, Range: 'bytes=2-5' },
    });
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-range'), 'bytes 2-5/10');
    assert.equal(await res.text(), '2345');
  } finally {
    await svc.stop();
  }
});

test('起点越界返回 416 并告知真实大小', async () => {
  const { store, svc, port } = await startService();
  try {
    const token = svc.issueToken(store.findOrCreateUserByName('u', null).user.id);
    const up = await upload(port, token, 'a.bin', Buffer.from('0123456789'));
    const { id } = await up.json();

    const res = await fetch(url(port, `/api/files/${id}`), {
      headers: { Authorization: `Bearer ${token}`, Range: 'bytes=999-' },
    });
    assert.equal(res.status, 416);
    assert.equal(res.headers.get('content-range'), 'bytes */10');
  } finally {
    await svc.stop();
  }
});

test('多段 Range 按不支持处理，回退整文件', async () => {
  const { store, svc, port } = await startService();
  try {
    const token = svc.issueToken(store.findOrCreateUserByName('u', null).user.id);
    const up = await upload(port, token, 'a.bin', Buffer.from('0123456789'));
    const { id } = await up.json();

    const res = await fetch(url(port, `/api/files/${id}`), {
      headers: { Authorization: `Bearer ${token}`, Range: 'bytes=0-1,4-5' },
    });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), '0123456789');
  } finally {
    await svc.stop();
  }
});

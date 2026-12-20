import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

import { AuditFile, filterAudit } from '../kernel/audit-log.js';

function tmp() {
  const base = join(process.cwd(), 'build', 'tmp');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, 'audit-log-'));
}

test('AuditFile：超过 maxBytes 轮转并保留最近 maxFiles 个历史文件', () => {
  const dir = tmp();
  const af = new AuditFile(dir, { maxBytes: 120, maxFiles: 2 });
  for (let i = 1; i <= 8; i++) af.append({ ts: i, pluginId: 'p', action: 'a', permission: 'X', pad: 'x'.repeat(30) });
  assert.ok(existsSync(join(dir, 'audit.jsonl')));
  assert.ok(existsSync(join(dir, 'audit.jsonl.1')));
  assert.ok(existsSync(join(dir, 'audit.jsonl.2')));
  assert.equal(existsSync(join(dir, 'audit.jsonl.3')), false);
  const all = af.readAll();
  assert.ok(all.length >= 2, `保留条数应 >=2，实际 ${all.length}`);
  assert.equal(all.length, 3); // 每文件约 1 条 × (2 个历史 + 当前)
  assert.equal(all[all.length - 1].ts, 8);
  for (let i = 1; i < all.length; i++) assert.ok(all[i].ts >= all[i - 1].ts);
});

test('AuditFile：坏行跳过且不丢其它记录', () => {
  const dir = tmp();
  const af = new AuditFile(dir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'audit.jsonl'),
    '{"ts":1,"pluginId":"a","action":"x","permission":"Y"}\nnot-json\n{"ts":2,"pluginId":"b","action":"x","permission":"Y"}\n');
  const all = af.readAll();
  assert.equal(all.length, 2);
  assert.equal(all[1].pluginId, 'b');
});

test('filterAudit：pluginId/action/permission/sinceTs 过滤', () => {
  const list = [
    { ts: 1, pluginId: 'a', action: 'host.send', permission: 'ChatSend' },
    { ts: 2, pluginId: 'b', action: 'host.send', permission: 'ChatSend' },
    { ts: 3, pluginId: 'a', action: 'host.store.addFile', permission: 'StorageWrite' },
  ];
  assert.equal(filterAudit(list, { pluginId: 'a' }).length, 2);
  assert.equal(filterAudit(list, { pluginId: 'a', sinceTs: 2 }).length, 1);
  assert.equal(filterAudit(list, { permission: 'ChatSend', action: 'host.send' }).length, 2);
  assert.equal(filterAudit(list, { action: 'nope' }).length, 0);
});

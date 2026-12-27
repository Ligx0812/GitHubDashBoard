import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readBackfillHistory, readLastBackfill, saveBackfillRun } from '../scripts/summary-runs.mjs';

const repo = (name, createdAt = '2026-12-01') => ({ fullName: 'demo/' + name, createdAt });
const event = n => ({ day: '2026-12-27', publishedAt: `2026-12-27T0${n}:00:00Z`,
  at: `2026-12-27T0${n}:03:05.000Z`, status: 'complete', generated: 0, failed: 0 });
async function fixture(t) {
  const cacheDir = await mkdtemp(join(tmpdir(), 'pulse-summary-runs-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  return cacheDir;
}

test('入榜按前后名单差集统计。同名重建算新增，大小写和排名变化不算，重启保留最近结果', async t => {
  const dir = await fixture(t);
  assert.equal(await readLastBackfill(dir), null);
  const first = await saveBackfillRun(dir, [repo('a'), repo('b'), repo('c')], event(1));
  assert.equal(first.added, null);
  const next = [repo('c', '2026-12-02'), repo('A'), repo('d'), repo('D')];
  const second = await saveBackfillRun(dir, next, { ...event(2), generated: 1, failed: 1 });
  assert.equal(second.added, 2);
  assert.deepEqual(second.details.added, ['demo/c', 'demo/D']);
  const expected = { at: second.at, status: 'complete', generated: 1, failed: 1, added: 2 };
  assert.deepEqual(await readLastBackfill(dir), expected);
  assert.equal(await saveBackfillRun(dir, next, { ...event(2), at: event(3).at }), null);
  assert.equal(await saveBackfillRun(dir, next, event(3), true), null);
  assert.deepEqual(await readLastBackfill(dir), expected);
  assert.equal((await saveBackfillRun(dir, next, event(4))).added, 0);
  assert.equal((await readLastBackfill(dir)).at, event(4).at);
});

test('旧日志仅暴露可确定的统计。忽略启动与残缺行，兼容同版升级和损坏快照', async t => {
  const dir = await fixture(t);
  const log = join(dir, 'backfill.jsonl');
  const legacy = { ...event(2), failed: undefined, generated: 3, unavailable: 2, secret: 'private-detail' };
  await writeFile(join(dir, 'backfill-state.json'), '{');
  await writeFile(log, 'x'.repeat(40000) + '\n' + JSON.stringify(legacy) + '\n{"status":"enabled"}\n{"unfinished"');
  assert.deepEqual(await readLastBackfill(dir), { at: legacy.at, status: 'complete', added: null, generated: 3, failed: null });
  assert.equal((await saveBackfillRun(dir, [repo('a')], { ...event(2), at: event(3).at })).added, 0);
  assert.equal((await saveBackfillRun(dir, [repo('b')], event(4))).added, 1);
});

test('历史合并快照与日志，倒序去重并在截取最近十轮前筛选，补录不覆盖首页结果', async t => {
  const dir = await fixture(t);
  assert.deepEqual(await readBackfillHistory(dir), []);
  const batch = await saveBackfillRun(dir, [repo('a')], { ...event(3), generated: 1, details: { generated: ['demo/a'] } });
  const recovered = { ...event(1), source: 'recovered', generated: 1, failed: null, details: { generated: ['demo/r'] } };
  const later = Array.from({ length: 14 }, (_, i) => ({ ...event(4), added: 0, at: new Date(Date.parse(event(4).at) + i * 1000).toISOString() }));
  const lines = [batch, ...later, { status: 'enabled' }, recovered].map(item => JSON.stringify(item)).join('\n');
  await writeFile(join(dir, 'backfill.jsonl'), lines + '\n{"incomplete":');
  const history = await readBackfillHistory(dir);
  assert.equal(history.length, 10);
  assert.deepEqual(history.map(r => r.at), later.slice(-10).reverse().map(r => r.at));
  assert.deepEqual(history[0].details, { added: [], generated: [], failed: [] });
  const changed = await readBackfillHistory(dir, true);
  assert.deepEqual(changed.map(r => r.at), [batch.at, recovered.at]);
  assert.equal(changed[1].recovered, true);
  assert.deepEqual(changed[1].details, { added: null, generated: ['demo/r'], failed: null });
  assert.equal((await readLastBackfill(dir)).at, batch.at);
});

test('旧批次缺失的名单不臆测，异常原文、路径、伪造片段和无效仓库名不进入接口', async t => {
  const dir = await fixture(t);
  const records = [
    { ...event(1), unavailable: 4, failed: undefined, generated: 2, secret: 'secret' },
    { ...event(2), failed: 3, added: 1, generated: 1, details: {
      added: ['../secret'], generated: ['<secret>/demo'], failed: [
        { fullName: 'demo/x', reason: 'model_429', body: 'secret' },
        { fullName: 'demo/y', reason: 'secret' },
        { fullName: 'demo/z', reason: 'cache_write', trace: 'secret' },
      ] } },
  ];
  await writeFile(join(dir, 'backfill.jsonl'), records.map(r => JSON.stringify(r)).join('\n'));
  const runs = await readBackfillHistory(dir);
  assert.doesNotMatch(JSON.stringify(runs), /secret|\.\./);
  assert.deepEqual(runs[1].details, { added: null, generated: null, failed: null });
  assert.equal(runs[0].details.generated, null);
  assert.equal(runs[0].details.added, null);
  assert.deepEqual(runs[0].details.failed.map(r => r.reason), ['DeepSeek 请求限流（429）', '未记录具体原因', '写入本机额度记录或摘要缓存失败']);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createCategoryRecorder, readCategoryHistory, readCategoryStatus } from '../scripts/category-runs.mjs';

const iso = minute => new Date(Date.UTC(2026, 11, 27, 12, minute)).toISOString();
const totals = { planned: 2, attempted: 1, classified: 1, failed: 0, missing: 0, unclear: 0 };
const run = minute => ({
  ...totals, startedAt: iso(minute - 1), at: iso(minute),
  items: [{ fullName: `demo/sample-${minute}`, status: 'classified', category: 'gaming' }],
});

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'category-runs-'));
  t.after(() => {
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    rmSync(root, { recursive: true, force: true });
  });
  const data = join(root, 'src/data');
  mkdirSync(data, { recursive: true });
  const warnings = [];
  return {
    root, warnings, recorder: createCategoryRecorder(root, message => warnings.push(message)),
    history: join(data, 'readme-category-runs.json'), progress: join(data, '.readme-category-progress.json'),
  };
}

test('覆盖统计以当前目录中有效的主分类为准，区分暂无目录、空目录和未分类', async t => {
  const { root } = fixture(t);
  assert.deepEqual(await readCategoryHistory(root), []);
  assert.deepEqual(await readCategoryStatus(root, null), {
    coverage: null, modelPending: null, lastBackfill: null, active: null, historyAvailable: true,
  });
  const coverage = async projects => (await readCategoryStatus(root, { projects })).coverage;
  assert.deepEqual(await coverage([]), { total: 0, covered: 0, missing: 0, byReadme: 0 });
  assert.deepEqual(await coverage([
    { category: 'gaming', categorySource: 'readme' }, { category: 'ai', categorySource: 'metadata' },
    { category: 'systems', categorySource: 'override', readmeCategory: { status: 'classified' } },
    { category: 'uncategorized', categorySource: 'readme' }, { category: 'unknown', categorySource: 'readme' }, {},
  ]), { total: 6, covered: 3, missing: 3, byReadme: 1 });
});

test('进行中的计数与上次完成记录隔离，未来和满两分钟的进度失效，关闭后清除', async t => {
  const { root, recorder, progress, warnings } = fixture(t);
  recorder.finish(run(1));
  const initial = { ...totals, engine: 'rules', startedAt: iso(2), attempted: 0, classified: 0 };
  recorder.progress(initial);
  const updated = () => Date.parse(JSON.parse(readFileSync(progress, 'utf8')).updatedAt);
  const status = now => readCategoryStatus(root, null, now);
  assert.deepEqual((await status(updated())).active, initial);
  const live = { ...totals, engine: 'rules', startedAt: initial.startedAt };
  recorder.progress({ ...live, error: 'private content', items: run(2).items });
  const clock = updated();
  assert.doesNotMatch(readFileSync(progress, 'utf8'), /private content|sample-2/);
  const current = await status(clock + 119_999);
  assert.deepEqual(current.active, live);
  assert.equal(current.lastBackfill.at, iso(1));
  assert.equal(Object.hasOwn(current.lastBackfill, 'items'), false);
  assert.equal((await status(clock + 120_000)).active, null);
  assert.equal((await status(clock - 1)).active, null);
  recorder.close();
  assert.equal(existsSync(progress), false);
  assert.equal((await status(clock)).active, null);
  assert.deepEqual(warnings, []);
});

test('只保留最近十次实际补齐，重复结束时间更新原轮，空轮不写入', async t => {
  const { root, recorder, history, warnings } = fixture(t);
  const empty = { ...run(15), attempted: 0, classified: 0, items: [] };
  recorder.finish(empty);
  assert.equal(existsSync(history), false);
  for (let minute = 1; minute <= 12; minute++) recorder.finish(run(minute));
  recorder.finish({ ...run(12), planned: 7 });
  const prior = readFileSync(history, 'utf8');
  recorder.finish(empty);
  recorder.close();
  assert.equal(readFileSync(history, 'utf8'), prior);
  assert.equal(JSON.parse(prior).runs.length, 10);
  const runs = await readCategoryHistory(root);
  assert.deepEqual(runs.map(entry => entry.at), Array.from({ length: 10 }, (_, index) => iso(12 - index)));
  assert.equal(runs[0].planned, 7);
  assert.equal((await readCategoryStatus(root, null)).lastBackfill.at, iso(12));
  assert.deepEqual(warnings, []);
});

test('只持久化受控字段，中文明细区分 HTTP 错误、未知异常、缺失和依据不足', async t => {
  const { root, recorder, history } = fixture(t);
  const secret = 'private content https://example.invalid/private';
  recorder.finish({
    ...run(1), planned: 6, attempted: 6, classified: 1, failed: 3, missing: 1, unclear: 1,
    deferredUntil: iso(60), message: secret, items: [
      { ...run(1).items[0], markdown: secret },
      { fullName: 'demo/limited', status: 'failed', reason: 'http_429', error: secret, retryAt: iso(120) },
      { fullName: 'demo/error', status: 'failed', reason: secret, retryAt: secret },
      { fullName: 'demo/prototype', status: 'failed', reason: '__proto__' },
      { fullName: 'demo/missing', status: 'missing', reason: secret },
      { fullName: 'demo/unclear', status: 'unclear', category: secret },
    ],
  });
  recorder.close();
  const raw = readFileSync(history, 'utf8');
  const [result] = await readCategoryHistory(root);
  assert.doesNotMatch(raw + JSON.stringify(result), /private content|example\.invalid|__proto__/);
  assert.deepEqual(JSON.parse(raw).runs[0].items.slice(1, 4).map(item => item.reason), ['http_429', 'read_error', 'read_error']);
  assert.equal(result.deferredUntil, iso(60));
  const [classified, limited, error, prototype, missing, unclear] = result.items;
  assert.equal(classified.categoryLabel, '游戏与模组');
  assert.match(limited.reason, /HTTP 429/);
  assert.equal(limited.retryAt, iso(120));
  assert.match(error.reason, /读取 README 失败/);
  assert.equal(error.retryAt, null);
  assert.equal(prototype.reason, error.reason);
  assert.match(missing.reason, /未找到 README 或文件为空/);
  assert.match(unclear.reason, /依据不足/);
});

test('损坏的单轮、重复工程和计数不符的记录被跳过，其余记录按结束时间倒序显示', async t => {
  const { root, history, progress } = fixture(t);
  const duplicate = run(4).items[0];
  writeFileSync(history, JSON.stringify({ runs: [
    run(1), null, { ...run(2), at: 'bad date' }, { ...run(3), items: [{ ...duplicate, fullName: '../unsafe' }] },
    { ...run(4), attempted: 2, classified: 2, items: [duplicate, { ...duplicate, fullName: duplicate.fullName.toUpperCase() }] },
    { ...run(5), attempted: 2 }, { ...run(6), classified: 0, missing: 1 },
    { ...run(7), classified: 0, missing: 1, recovered: true, items: [{ fullName: 'demo/gone', status: 'missing' }] },
  ] }));
  writeFileSync(progress, JSON.stringify({ ...run(8), updatedAt: iso(8), attempted: 9 }));
  const runs = await readCategoryHistory(root);
  assert.deepEqual(runs.map(entry => entry.at), [iso(7), iso(1)]);
  assert.match(runs[0].items[0].reason, /HTTP 404/);
  const status = await readCategoryStatus(root, null, Date.parse(iso(8)));
  assert.equal(status.historyAvailable, true);
  assert.equal(status.lastBackfill.at, iso(7));
  assert.equal(status.active, null);
});

test('损坏的文件不阻断目录统计或采集，保留原历史并使用固定告警', async t => {
  const { root, recorder, history, progress, warnings } = fixture(t);
  writeFileSync(progress, '{broken');
  for (const damaged of ['{private content', '{"runs":"private content"}']) {
    writeFileSync(history, damaged);
    await assert.rejects(readCategoryHistory(root));
    assert.deepEqual(await readCategoryStatus(root, { projects: [{ category: 'ai' }] }), {
      coverage: { total: 1, covered: 1, missing: 0, byReadme: 0 },
      modelPending: 0, lastBackfill: null, active: null, historyAvailable: false,
    });
    recorder.finish(run(1));
    assert.equal(readFileSync(history, 'utf8'), damaged);
  }
  recorder.close();
  assert.equal(warnings.length, 2);
  assert.doesNotMatch(warnings.join(' '), /private content/);
});

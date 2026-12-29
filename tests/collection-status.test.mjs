import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createCollectionStatus } from '../scripts/collection-status.mjs';
import { createDashboardQuota } from '../scripts/dashboard-quota.mjs';

const target = '2026-12-27T00:00:00.000Z';
const checkpoint = { target, windowEnd: target, checkedAt: '2026-12-27T00:20:00.000Z',
  available: 120, pending: 100, cooldownPending: 5 };
const schedule = { Daily: true, State: 'Ready', Times: ['09:10', '10:15', '11:20'] };

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pulse-collection-status-'));
  t.after(() => {
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const writer = path => {
    const dir = join(root, path);
    mkdirSync(dir, { recursive: true });
    return (file, value) => writeFileSync(join(dir, file), typeof value === 'string' ? value : JSON.stringify(value));
  };
  let clock = Date.parse('2026-12-27T01:15:00Z');
  const now = () => clock;
  const getQuota = createDashboardQuota({ now, env: { GITHUB_PULSE_DASHBOARD_QUOTA: '0' } });
  return { task: writer('.scratch/scheduled-sync'), data: writer('src/data'),
    setTime: value => { clock = Date.parse(value); }, read: createCollectionStatus({ root, now, getQuota }) };
}

for (const [profile, label] of [['hot', '主任务'], ['recovery', '守护补采']]) {
  test(label + '只使用匹配本轮锁和启动时间的最新有效批次，优先于旧检查点', async t => {
    const { task, data, read } = fixture(t);
    task('daily-state.json', checkpoint);
    task('last-start.json', { profile, startedAt: '2026-12-27T01:10:04Z' });
    data('.sync.lock', { acquiredAt: '2026-12-27T01:10:03Z' });
    const stem = '2026-12-27-091000';
    const watch = profile === 'recovery';
    const resetAt = '2026-12-27T02:00:00.000Z';
    const batch = { stage: watch ? 'history-after' : 'history-before', at: '2026-12-27T01:14:00.000Z',
      cutoff: target, available: 123, pending: 21, cooldownPending: 3, quota: { remaining: 2300, resetAt } };
    task(stem + (watch ? '.log' : '-watch.log'), { ...batch, pending: 0 });
    task(stem + (watch ? '-watch.log' : '.log'), '\uFEFF' + [
      { stage: 'core-quota', remaining: 3000, limit: 5000, resetAt },
      { ...batch, at: '2026-12-27T01:12:00.000Z', pending: 48 }, batch,
      { stage: batch.stage, after: { pending: 9 } }, { ...batch, pending: 999 },
    ].map(value => JSON.stringify(value)).join('\r\n') + '\r\n{"stage":');
    const status = await read();
    assert.equal(status.state, 'running');
    assert.equal(status.checkedAt, batch.at);
    assert.equal(status.available, 123);
    assert.equal(status.completed, 102);
    assert.equal(status.pending, 21);
    assert.equal(status.cooldown, 3);
    assert.equal(status.quota.remaining, 2300);
    assert.equal(status.quota.limit, 5000);

    data('.sync.lock', { acquiredAt: '2026-12-27T01:14:00Z' });
    const idle = await read();
    assert.notEqual(idle.state, 'running');
    assert.equal(idle.pending, checkpoint.pending);
  });
}

test('北京时间 08:00 切换统计日，昨天的检查点和已发布快照都不能延续完成数', async t => {
  const { task, data, setTime, read } = fixture(t);
  task('daily-state.json', { ...checkpoint, pending: 0, cooldownPending: 0, complete: true });
  data('precomputed.json', { generatedAt: checkpoint.checkedAt, windowEnd: target, metrics: { tracked: 120, weekKnown: 120 } });
  task('task-registration.json', schedule);
  setTime('2026-12-28T07:59:59+08:00');
  const before = await read();
  assert.equal(before.state, 'complete');
  assert.equal(before.completed, 120);
  setTime('2026-12-28T08:00:00+08:00');
  const after = await read();
  assert.equal(after.target, '2026-12-28T00:00:00.000Z');
  assert.equal(after.state, 'waiting');
  assert.equal(after.completed, 0);
  assert.equal(after.pending, 120);
  assert.equal(after.cooldown, null);
  assert.equal(after.publishedAt, checkpoint.checkedAt);
});

test('缺少调度状态时按发布快照的完整周月历史计数，周数据齐全不等于采集完成', async t => {
  const { task, data, read } = fixture(t);
  task('task-registration.json', schedule);
  data('precomputed.json', { generatedAt: checkpoint.checkedAt, windowEnd: target,
    metrics: { tracked: 120, weekKnown: 120, historyCompleteCount: 112 } });
  const status = await read();
  assert.equal(status.state, 'waiting');
  assert.equal(status.completed, 112);
  assert.equal(status.pending, 8);
});

test('旧发布快照只可使用同截止日、相同样本的月榜覆盖，无法核实时保留未知', async t => {
  for (const [windowEnd, candidates, completed] of [[target, 120, 110], [target, 115, null], [null, 120, null], [null, null, null]]) {
    const { data, read } = fixture(t);
    const month = { field: 'monthAdded', windowEnd, coverage: { candidates, eligible: 110 } };
    data('precomputed.json', { generatedAt: checkpoint.checkedAt, windowEnd: target,
      metrics: { tracked: 120, weekKnown: 120 }, boards: candidates ? { surge: [month] } : undefined });
    const status = await read();
    assert.equal(status.completed, completed);
    assert.equal(status.pending, completed === null ? null : 120 - completed);
    assert.notEqual(status.state, 'complete');
  }
});

test('基础信息显示全目录与重点缺口，零点不沿用昨天的完成数，增星换日不干扰当日进度', async t => {
  const { task, data, setTime, read } = fixture(t);
  const cutoff = '2026-12-27T16:00:00.000Z';
  task('daily-state.json', { ...checkpoint, metadata: { total: 120, available: 10, pending: 0 } });
  assert.equal((await read()).metadata, null);
  setTime('2026-12-28T00:02:00+08:00');
  const metadata = { cutoff, total: 120, totalPending: 80, available: 10, pending: 2 };
  data('precomputed.json', { generatedAt: cutoff, windowEnd: target, metrics: { tracked: 120, metadata } });
  assert.deepEqual((await read()).metadata, { cutoff, available: 120, completed: 40, pending: 80,
    priorityRequired: 10, priorityPending: 2 });
  task('daily-state.json', { ...checkpoint, checkedAt: '2026-12-28T00:01:00+08:00', metadata: { ...metadata, totalPending: 44 } });
  setTime('2026-12-28T08:00:00+08:00');
  const current = await read();
  assert.equal(current.metadata.pending, 44);
  assert.equal(current.completed, 0);
  setTime('2026-12-29T00:00:00+08:00');
  assert.equal((await read()).metadata, null);
});

test('运行中基础信息独立跟随最新入库批次，普通工程未更新也可触发补采', async t => {
  const { task, data, setTime, read } = fixture(t);
  const cutoff = '2026-12-26T16:00:00.000Z';
  const metadata = { cutoff, total: 120, totalPending: 60, available: 10, pending: 0 };
  task('daily-state.json', { ...checkpoint, pending: 0, metadata });
  task('last-start.json', { profile: 'hot', startedAt: '2026-12-27T01:10:04Z' });
  data('.sync.lock', { acquiredAt: '2026-12-27T01:10:03Z' });
  task('2026-12-27-091000.log', { stage: 'metadata-checkpoint', at: '2026-12-27T01:14:00Z',
    metadata: { cutoff, total: 120, totalPending: 20 } });
  assert.equal((await read()).metadata.completed, 100);
  setTime('2026-12-27T16:30:00+08:00');
  task('task-registration.json', { ...schedule, Times: ['00:05', '15:40'], Watchdog: { IntervalMinutes: 15 } });
  assert.equal((await read()).next.kind, 'recovery');
  task('daily-state.json', { ...checkpoint, pending: 0, complete: true, discoveryPlanned: true,
    nextRunAt: '2026-12-27T09:12:00Z', metadata: { ...metadata, totalPending: 0 } });
  assert.deepEqual((await read()).next, { kind: 'discovery', at: '2026-12-27T09:15:00.000Z' });
});

test('未注册或已禁用时不预测下一轮，无数据时保留未知值', async t => {
  const { task, read } = fixture(t);
  const empty = await read();
  assert.equal(empty.state, 'unconfigured');
  assert.equal(empty.next, null);
  assert.equal(empty.completed, null);
  assert.equal(empty.pending, null);
  task('daily-state.json', checkpoint);
  task('task-registration.json', { ...schedule, State: 'Disabled' });
  const disabled = await read();
  assert.equal(disabled.state, 'unconfigured');
  assert.equal(disabled.next, null);
  assert.equal(disabled.completed, 20);
});

test('额度达到保留值或处在退避期均暂停，跳过保护期内的固定轮次', async t => {
  const { task, setTime, read } = fixture(t);
  task('task-registration.json', schedule);
  task('daily-state.json', { ...checkpoint, quota: { remaining: 100, resetAt: '2026-12-27T02:20:00Z' } });
  const limited = await read();
  assert.equal(limited.state, 'paused');
  assert.deepEqual(limited.next, { kind: 'regular', at: '2026-12-27T03:20:00.000Z' });
  setTime('2026-12-27T02:21:00Z');
  task('daily-state.json', { ...checkpoint, retryAfter: '2026-12-27T02:30:00Z' });
  const backingOff = await read();
  assert.equal(backingOff.quota, null);
  assert.equal(backingOff.state, 'paused');
  setTime('2026-12-27T02:30:00Z');
  assert.equal((await read()).state, 'waiting');
});

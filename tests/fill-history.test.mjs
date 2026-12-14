import test from 'node:test';
import assert from 'node:assert/strict';
import { fillStarHistory, historyTiers, rotationSlot } from '../scripts/fill-star-history.mjs';
import { runScheduledSync as runScheduled } from '../scripts/sync-scheduled.mjs';

const NOW = Date.parse('2026-11-02T00:13:00Z');
const DAY = 86400000;
const runScheduledSync = options => runScheduled({ inspect: async () => ({available: 1, pending: 0, staleWindow: false, cutoff: '2026-11-02T00:00:00.000Z'}), ...options });
const anchor = Date.parse('2026-11-01T00:00:00Z');
const weeks = () => Array.from({ length: 6 }, (_, i) => ({ week: (anchor - i * 7 * DAY) / 1000, total: 7, days: Array(7).fill(1) }));
const projects = count => Array.from({ length: count }, (_, i) => ({ fullName: `test/repo-${i}`, githubId: i + 1,
  availability: 'available', fetchedAt: new Date(NOW).toISOString(), createdAt: '2024-01-01T00:00:00Z', stars: 100 }));
const record = fetchedAt => ({ source: 'github-star-history', fetchedAt, weeks: weeks() });
const cache = repositories => ({ schemaVersion: 1, repositories, status: {} });
const response = (status = 200, headers = {}, payload = weeks()) => new Response(JSON.stringify(payload), { status, headers });

test('新完整统计日即使缓存不足两小时也会补齐，随后同日不重复请求', async () => {
  const rows = projects(1);
  let calls = 0;
  const options = { now: () => NOW, fetchImpl: async () => { calls++; return response(); } };
  const first = await fillStarHistory(rows, cache({ 'test/repo-0': record('2026-11-01T23:30:00Z') }), options);
  assert.equal(first.before.staleWindow, true);
  assert.equal(first.requests, 1);
  assert.equal(first.after.cutoff, '2026-11-02T00:00:00.000Z');
  assert.equal(first.after.pending, 0);
  const second = await fillStarHistory(rows, first.activity, options);
  assert.equal(second.requests, 0);
  assert.equal(calls, 1);
});

test('分批补齐只请求缺口并遵守整轮预算，固定时钟也能正确累计', async () => {
  const seen = [];
  const saved = [];
  const result = await fillStarHistory(projects(5), cache({}), { now: () => NOW, maxRequests: 3, batchSize: 2,
    fetchImpl: async url => { seen.push(url); return response(); }, save: async value => saved.push(value) });
  assert.equal(result.requests, 3);
  assert.equal(result.updated, 3);
  assert.equal(result.after.pending, 2);
  assert.equal(result.reason, 'request-budget');
  assert.equal(new Set(seen).size, 3);
  assert.ok(saved.length >= 2);
});

test('单个工程 403 而额度仍充足时，本轮继续补齐而不是整轮判定限流', async () => {
  let calls = 0;
  const result = await fillStarHistory(projects(3), cache({}), { now: () => NOW, token: 'test-token',
    fetchImpl: async url => {
      calls += 1;
      if (url.includes('repo-1')) return response(403, { 'x-ratelimit-remaining': '4995', 'x-ratelimit-reset': String((NOW + 3600000) / 1000) }, {});
      return response();
    } });
  assert.equal(calls, 3);                      // 被拒的工程只占一次请求，其余继续
  assert.notEqual(result.reason, 'rate-limit'); // 协调器据此不再跳过元数据阶段
  assert.equal(result.updated, 2);
  assert.equal(result.after.pending, 1);       // 缺口只留下真正被拒的那一个
});

test('接口周锚点不在 UTC 零点时也能补齐，不被判成 upstream-delay', async () => {
  const anchor0800 = Date.parse('2026-10-25T08:00:00Z');
  const weeks0800 = () => Array.from({ length: 6 }, (_, i) => ({ week: (anchor0800 - i * 7 * DAY) / 1000, total: 7, days: Array(7).fill(1) }));
  const result = await fillStarHistory(projects(2), cache({}), { now: () => NOW,
    fetchImpl: async () => response(200, {}, weeks0800()) });
  assert.equal(result.updated, 2);                                 // 此前会被零点硬编码全部拒绝
  assert.equal(result.after.cutoff, '2026-11-01T08:00:00.000Z');   // 采纳接口自身的日界
  assert.equal(result.after.pending, 0);
  assert.notEqual(result.reason, 'upstream-error');
});

test('元数据阶段撞上全局限额后，本轮不再发历史请求并记为 blocked', async () => {
  const now = Date.parse('2026-11-02T00:13:00Z');
  const current = { available: 1, pending: 0, staleWindow: false, cutoff: '2026-11-02T00:00:00.000Z', metadata: { pending: 5 } };
  const fills = [];
  const result = await runScheduled({ profile: 'full', now: () => now, inspect: async () => current, report: () => {},
    fill: async stage => { fills.push('fill'); return { requests: 0, reason: 'complete', before: current, after: current }; },
    collect: async () => ({ requests: 3, exitCode: 1, retryAfter: new Date(now + 3600000).toISOString() }) });
  assert.equal(fills.length, 1);                       // 只有 history-before，history-after 被退避挡住
  const after = result.phases.find(p => p.stage === 'history-after');
  assert.equal(after.requests, 0);
  assert.equal(after.reason, 'rate-limit');            // 共享退避，不再撞同一堵墙
  assert.equal(result.rateLimited, true);
  assert.equal(result.status, 'blocked');              // 受限是等待而非失败
  assert.equal(result.exitCode, 0);
  assert.ok(Date.parse(result.blockedUntil) > now);
});

test('每日必需集合按榜单相关性分层，历史未知的工程必须留在其中', () => {
  const now = Date.parse('2026-11-02T00:00:00Z');
  const base = { activityWindowEnd: '2026-11-02T00:00:00.000Z', monthAdded: 1, weekAdded: 0, prevWeekAdded: 0 };
  const rows = [
    { ...base, fullName: 'a/cold', createdAt: '2020-01-01T00:00:00Z' },
    { ...base, fullName: 'a/hot', createdAt: '2020-01-01T00:00:00Z', weekAdded: 150 },
    { ...base, fullName: 'a/new', createdAt: '2026-10-20T00:00:00Z' },
    { ...base, fullName: 'a/unknown', createdAt: '2020-01-01T00:00:00Z', weekAdded: null, activityWindowEnd: null },
  ];
  const { daily, rotating } = historyTiers(rows, now);
  assert.deepEqual(daily.map(p => p.fullName).sort(), ['a/hot', 'a/new', 'a/unknown']);
  assert.ok(rotating.every(p => !daily.includes(p)));   // 两个集合互斥
});

test('长尾按三天分区轮转，任一天约轮三分之一且三天全覆盖', () => {
  const names = Array.from({ length: 300 }, (_, i) => `tail/repo-${i}`);
  for (const day of [100, 101, 102]) {
    const bucket = names.filter(name => rotationSlot(name, day));
    assert.ok(bucket.length > 60 && bucket.length < 140, `第 ${day} 天批次 ${bucket.length}`);
  }
  const covered = names.filter(name => [100, 101, 102].some(day => rotationSlot(name, day)));
  assert.equal(covered.length, 300);
});

test('当日集合已齐时仍用剩余预算轮转长尾', async () => {
  const now = Date.parse('2026-11-02T00:13:00Z');
  const dayIndex = Math.floor(now / DAY);
  const tail = Array.from({ length: 20 }, (_, i) => `tail/repo-${i}`).find(name => rotationSlot(name, dayIndex));
  const olderAnchor = Date.parse('2026-10-25T00:00:00Z');   // 最新周止于 11-01，窗口落后一个统计日
  const olderWeeks = Array.from({ length: 6 }, (_, i) => ({ week: (olderAnchor - i * 7 * DAY) / 1000, total: 7, days: Array(7).fill(1) }));
  const rows = [
    { fullName: 'main/repo', githubId: 1, availability: 'available', stars: 100, fetchedAt: new Date(now).toISOString(), createdAt: '2026-10-20T00:00:00Z' },
    { fullName: tail, githubId: 2, availability: 'available', stars: 100, fetchedAt: new Date(now).toISOString(), createdAt: '2025-01-01T00:00:00Z' },
  ];
  const cache = { schemaVersion: 1, repositories: {
    'main/repo': record('2026-11-02T00:00:00Z'),
    [tail]: { source: 'github-star-history', fetchedAt: '2026-11-01T23:00:00.000Z', weeks: olderWeeks },
  }, status: {} };
  const seen = [];
  const result = await fillStarHistory(rows, cache, { now: () => now,
    fetchImpl: async url => { seen.push(new URL(url).pathname); return response(); } });
  assert.equal(result.before.pending, 0);                     // 当日验收已无缺口
  assert.equal(result.before.rotating, 1);                    // 长尾只有今天轮到的那一个
  assert.deepEqual(seen, [`/repos/${tail}/stargazers/history`]); // 只补长尾，不动已齐的当日集合
  assert.equal(result.updated, 1);
});

test('404 冷却项不会阻塞其他工程，也不会反复请求', async () => {
  const rows = projects(3);
  const seen = [];
  const result = await fillStarHistory(rows, { ...cache({}), status: { historyUnavailable: { 'test/repo-0': new Date(NOW + DAY).toISOString() } } }, {
    now: () => NOW, batchSize: 1, fetchImpl: async url => { seen.push(url); return response(url.includes('repo-1/') ? 404 : 200); },
  });
  assert.equal(result.requests, 2);
  assert.equal(result.updated, 1);
  assert.equal(result.after.pending, 2);
  assert.ok(seen.every(url => !url.includes('repo-0/')));
  assert.equal(new Set(seen).size, 2);
});

test('请求额度停止时仍保存已成功历史，后续批次不越过重置时间', async () => {
  let saved;
  const result = await fillStarHistory(projects(2), cache({}), { now: () => NOW,
    fetchImpl: async () => response(200, { 'x-ratelimit-remaining': '5', 'x-ratelimit-reset': String((NOW + DAY) / 1000) }),
    save: async value => { saved = value; },
  });
  assert.equal(result.requests, 1);
  assert.equal(result.reason, 'rate-limit');
  assert.equal(Object.keys(saved.repositories).length, 1);
});

test('接口只返回部分历史时，本轮只尝试一次并保留真实缺口', async () => {
  const now = Date.parse('2026-11-04T12:00:00Z');
  const result = await fillStarHistory(projects(1), cache({}), { now: () => now, fetchImpl: async () => response(200, {}, weeks().slice(0, 1)) });
  assert.equal(result.requests, 1);
  assert.equal(result.updated, 1);
  assert.equal(result.after.pending, 1);
  assert.equal(result.after.weekEligible, 0);
});

test('接口响应尚未覆盖最新完整统计日时分类为延迟并保留可重试缺口', async () => {
  const now = Date.parse('2026-11-10T05:00:00Z');
  const result = await fillStarHistory(projects(1), cache({}), { now: () => now, fetchImpl: async () => response(200, {}, weeks()) });
  assert.equal(result.reason, 'upstream-delay');
  assert.equal(result.after.pending, 1);
  assert.equal(result.updated, 0);
  assert.equal(result.activity.status.historyAttempts['test/repo-0'].errorKind, 'upstream-delay');
  assert.ok(Date.parse(result.activity.status.historyAttempts['test/repo-0'].retryAfter) > now);
});

test('HTTP 限额响应按等待处理并保存冷却状态，不当作持续接口故障', async () => {
  const result = await fillStarHistory(projects(2), cache({}), { token: 'test-token', now: () => NOW,
    fetchImpl: async () => response(403, { 'retry-after': '3600' }) });
  assert.equal(result.requests, 1);
  assert.equal(result.reason, 'rate-limit');
  assert.ok(Date.parse(result.activity.status.retryAfter) > NOW);
});

test('运行时间预算到期后不再发新请求', async () => {
  let clock = NOW;
  const result = await fillStarHistory(projects(3), cache({}), { now: () => clock, maxRuntimeMs: 1000, batchSize: 1,
    fetchImpl: async () => { clock += 1000; return response(); } });
  assert.equal(result.requests, 1);
  assert.equal(result.reason, 'time-budget');
});

test('自动八轮先补历史再采元数据，最后补新候选，共享请求预算', async () => {
  const seen = [];
  let round = 0;
  const result = await runScheduledSync({ profile: 'full', budget: 4600, maxNewPerRound: 50, now: () => NOW, report: () => {},
    fill: async options => { seen.push(['fill', options.maxRequests]); return { requests: ++round === 1 ? 4000 : 100, updated: 1, reason: 'complete' }; },
    collect: async options => { seen.push(['metadata', options.budget]); assert.equal(options.limit, 3000); assert.equal(options.discover, true); return { requests: 400, exitCode: 0 }; },
  });
  assert.deepEqual(seen, [['fill', 4600], ['metadata', 550], ['fill', 200]]);
  assert.equal(result.requests, 4500);
  assert.equal(result.remaining, 100);
});

test('热榜轮保留元数据上限，同时有额度补齐历史', async () => {
  let round = 0;
  const result = await runScheduledSync({ profile: 'hot', now: () => NOW, report: () => {},
    fill: async () => ({ requests: round++ ? 100 : 0, updated: 0, reason: 'complete' }),
    collect: async options => { assert.equal(options.limit, 300); assert.equal(options.budget, 450); assert.equal(options.discover, false); return { requests: 300, exitCode: 0 }; },
  });
  assert.equal(result.requests, 400);
});

test('维护轮把当日元数据缺口作为定向名单，冷却项不占名额', async () => {
  const current = { available: 100, pending: 0, staleWindow: false, cutoff: '2026-11-02T00:00:00.000Z',
    metadata: { pending: 2 },
    metadataPendingRepositories: [{ fullName: 'owner/live', retryAt: null },
      { fullName: 'owner/cooling', retryAt: new Date(NOW + 3600000).toISOString() }] };
  let seen;
  await runScheduledSync({ profile: 'hot', inspect: async () => current, now: () => NOW, report: () => {},
    fill: async () => ({ requests: 0, reason: 'complete' }),
    collect: async options => { seen = options; return { requests: 1, exitCode: 0 }; },
  });
  // 不传名单时采集器按全局最旧排序，靠前的是三天轮转的长尾，当日缺口几乎不会推进。
  assert.deepEqual(seen.metadataNames, ['owner/live']);
});

test('没有当日缺口时保持全量刷新，不强行定向到空名单', async () => {
  const current = { available: 100, pending: 0, staleWindow: false, cutoff: '2026-11-02T00:00:00.000Z',
    metadata: { pending: 0 }, metadataPendingRepositories: [] };
  let seen;
  await runScheduledSync({ profile: 'hot', inspect: async () => current, now: () => NOW, report: () => {},
    fill: async () => ({ requests: 0, reason: 'complete' }),
    collect: async options => { seen = options; return { requests: 1, exitCode: 0 }; },
  });
  assert.equal(seen.metadataNames, null);
});

test('日界轮历史阶段为元数据保留预算，不再独吞整轮额度', async () => {
  const current = { available: 1000, pending: 900, staleWindow: false, cutoff: '2026-11-02T00:00:00.000Z',
    metadata: { pending: 500 },
    metadataPendingRepositories: Array.from({ length: 500 }, (_, i) => ({ fullName: `owner/r${i}`, retryAt: null })) };
  const allowances = [];
  await runScheduledSync({ profile: 'hot', budget: 4600, inspect: async () => current, now: () => NOW, report: () => {},
    fill: async options => { allowances.push(options.maxRequests); return { requests: 1, reason: 'request-budget' }; },
    collect: async () => ({ requests: 1, exitCode: 0 }),
  });
  assert.equal(allowances[0], 4600 - 450);   // 元数据这一轮最多能花 450，先留出来
});

test('接口要求等待重置时自动任务暂停剩余阶段', async () => {
  const result = await runScheduledSync({ report: () => {},
    fill: async () => ({ requests: 0, updated: 0, reason: 'rate-limit' }),
    collect: async () => assert.fail('不能继续元数据请求'),
  });
  assert.equal(result.phases.length, 1);
});

test('自动任务时间用完后保留补采结果并跳过剩余工作', async () => {
  let clock = NOW;
  const result = await runScheduledSync({ now: () => clock, maxRuntimeMs: 1000, report: () => {},
    fill: async () => { clock += 1000; return { requests: 1, updated: 1, reason: 'time-budget' }; },
    collect: async () => assert.fail('不能越过截止时间'),
  });
  assert.equal(result.requests, 1);
  assert.equal(result.phases.length, 1);
});

test('元数据失败仍执行可保存的历史补齐，并保留失败告警', async () => {
  let count = 0;
  const result = await runScheduledSync({ report: () => {}, fill: async () => { count++; return { requests: 0, updated: 0, reason: 'complete' }; },
    collect: async () => ({ requests: 1, exitCode: 1 }) });
  assert.equal(count, 2);
  assert.equal(result.exitCode, 1);
});

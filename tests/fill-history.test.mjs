import test from 'node:test';
import assert from 'node:assert/strict';
import { fillStarHistory, historyTiers, inspectHistoryState } from '../scripts/fill-star-history.mjs';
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
  const second = await fillStarHistory(rows, first.activity, { ...options, save: () => assert.fail('空轮不重复写入历史') });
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

test('所有工程每日都需增星历史，新建、活跃和历史未知的工程优先', () => {
  const now = Date.parse('2026-11-02T00:00:00Z');
  const base = { activityWindowEnd: '2026-11-02T00:00:00.000Z', monthAdded: 1, weekAdded: 0, prevWeekAdded: 0 };
  const rows = [
    { ...base, fullName: 'a/cold', createdAt: '2020-01-01T00:00:00Z' },
    { ...base, fullName: 'a/hot', createdAt: '2020-01-01T00:00:00Z', weekAdded: 150 },
    { ...base, fullName: 'a/new', createdAt: '2026-10-20T00:00:00Z' },
    { ...base, fullName: 'a/unknown', createdAt: '2020-01-01T00:00:00Z', weekAdded: null, activityWindowEnd: null },
  ];
  const { daily, priority } = historyTiers(rows, now);
  assert.deepEqual(daily, rows);
  assert.deepEqual(priority.map(p => p.fullName).sort(), ['a/hot', 'a/new', 'a/unknown']);
});

test('两类在榜业务工程都优先且跨板块去重，停止维护的工程仍在普通队列', () => {
  const rows = projects(4);
  for (const p of rows) p.pushedAt = new Date(NOW - DAY).toISOString();
  rows[0].description = '直播中控';
  rows[1].description = '零售门店的库存管理和收银';
  rows[2].description = '直播电商，直播带货';
  rows[2].topics = ['ecommerce'];
  rows[3].description = '直播电商，直播带货';
  rows[3].pushedAt = '2024-01-01T00:00:00Z';
  for (const p of rows) p.fetchedAt = '2026-10-28T00:00:00Z';
  const activity = cache(Object.fromEntries(rows.map(p => [p.fullName, behind(0)])));
  const state = inspectHistoryState({ projects: rows }, activity, NOW);
  assert.equal(state.priorityRequired, 3);
  assert.deepEqual(state.metadataPendingRepositories.map(p => p.fullName).sort(), rows.slice(0, 3).map(p => p.fullName));
  assert.deepEqual(state.extraMetadataPendingRepositories, ['test/repo-3']);
  assert.equal(state.metadata.totalPending, 4);
});

test('全目录基础信息在北京零点重算，08:00 切换历史统计日不抹掉凌晨更新', () => {
  const rows = projects(3);
  const midnight = Date.parse('2026-11-02T00:00:00+08:00');
  rows[0].fetchedAt = new Date(midnight - 1).toISOString();
  rows[1].fetchedAt = new Date(midnight).toISOString();
  rows[2].fetchedAt = new Date(midnight - 100).toISOString();
  rows[2].nextRetryAt = new Date(NOW + DAY).toISOString();
  const activity = cache(Object.fromEntries(rows.map(p => [p.fullName, behind(1)])));
  for (const time of [midnight, NOW]) {
    const { metadata } = inspectHistoryState({ projects: rows }, activity, time);
    assert.equal(Date.parse(metadata.cutoff), midnight);
    assert.equal(metadata.total, 3);
    assert.equal(metadata.totalPending, 2);
    assert.equal(metadata.retryablePending, 1);
  }
});

function behind(days, added = 1) {
  const fetchedAt = new Date(NOW - days * DAY).toISOString();
  return { ...record(fetchedAt), weeks: weeks().map(row => ({
    week: row.week - (days > 1 ? 7 * DAY / 1000 : 0), days: Array(7).fill(added), total: added * 7,
  })) };
}

test('预算紧张时先补重点，再按旧日界补长尾，下一轮仅请求剩余缺口', async () => {
  const rows = projects(7);
  rows[0].createdAt = rows[6].createdAt = '2026-10-20T00:00:00Z';
  // 仅重点集合中的两个元数据过期，所有长尾的元数据均过期。
  for (const i of [0, 2, 3, 4, 5]) rows[i].fetchedAt = '2026-10-29T00:00:00Z';
  const activity = cache({
    'test/repo-0': behind(1), 'test/repo-1': behind(1, 20), // repo-2 从未采过
    'test/repo-3': behind(2), 'test/repo-4': behind(4),
    'test/repo-5': behind(0), 'test/repo-6': behind(0),
  });
  const seen = [];
  const options = { now: () => NOW, maxRequests: 4,
    fetchImpl: async url => { seen.push(new URL(url).pathname.split('/')[3]); return response(); } };
  const first = await fillStarHistory(rows, activity, options);
  assert.equal(first.before.required, rows.length);
  assert.equal(first.before.rotating, 0);
  assert.equal(first.before.priorityRequired, 4);
  assert.equal(first.before.pending, 5);
  assert.equal(first.before.metadata.available, 4);
  assert.equal(first.before.metadata.pending, 2);
  assert.equal(first.before.metadata.total, rows.length);
  assert.deepEqual(seen.slice(0, 3).sort(), ['repo-0', 'repo-1', 'repo-2']);
  assert.equal(seen[3], 'repo-4');
  assert.equal(first.requests, 4);
  assert.equal(first.after.pending, 1);
  const second = await fillStarHistory(rows, first.activity, options);
  assert.deepEqual(seen.slice(4), ['repo-3']);
  assert.equal(second.requests, 1);
  assert.equal(second.after.pending, 0);
});

test('冷却中的重点不阻挡长尾，所有未更新的工程仍按实际缺口披露', async () => {
  const rows = projects(4);
  const activity = cache({ 'test/repo-1': behind(1), 'test/repo-2': behind(3), 'test/repo-3': behind(2) });
  activity.status.historyAttempts = {
    'test/repo-0': { retryAfter: new Date(NOW + DAY).toISOString() },
    'test/repo-2': { retryAfter: new Date(NOW + DAY).toISOString() },
  };
  const seen = [];
  const result = await fillStarHistory(rows, activity, { now: () => NOW,
    fetchImpl: async url => { seen.push(new URL(url).pathname.split('/')[3]); return response(); } });
  assert.deepEqual(seen, ['repo-3', 'repo-1']);
  assert.equal(result.requests, 2);
  assert.equal(result.after.pending, 2);
  assert.equal(result.after.cooldownPending, 2);
  assert.equal(result.after.retryablePending, 0);
  assert.equal(result.reason, 'cooldown-or-upstream-delay');
});

test('空闲元数据名单按最早采样时间排列，排除重点、不可用、冷却和当日已更新的工程', () => {
  const rows = projects(8);
  for (const row of rows) row.fetchedAt = '2026-10-29T00:00:00Z';
  rows[0].createdAt = '2026-10-20T00:00:00Z';
  rows[1].nextRetryAt = new Date(NOW + DAY).toISOString();
  rows[2].fetchedAt = '2026-11-01T16:00:00Z';
  rows[3].availability = 'unavailable';
  rows[4].fetchedAt = null;
  rows[6].fetchedAt = '2026-10-26T00:00:00Z';
  const activity = cache(Object.fromEntries(rows.map(p => [p.fullName, behind(0)])));
  activity.status.historyUnavailable = { 'test/repo-7': new Date(NOW + DAY).toISOString() };
  const state = inspectHistoryState({ projects: rows }, activity, NOW);
  assert.deepEqual(state.extraMetadataPendingRepositories, ['test/repo-4', 'test/repo-6', 'test/repo-5']);
  assert.deepEqual(state.metadataPendingRepositories.map(p => p.fullName), ['test/repo-0']);
  assert.equal(state.metadata.available, 1);
  assert.equal(state.metadata.pending, 1);
  assert.equal(state.required, 6);
  assert.equal(state.pending, 0);
});

test('只有带访问状态和稳定 ID、到期的不可用工程进入复核，不改变当前公开目录分母', () => {
  const rows = projects(7);
  for (const p of rows.slice(1)) {
    p.availability = 'unavailable';
    p.nextRetryAt = new Date(NOW - 1).toISOString();
  }
  rows[1].accessIssue = 'blocked';
  rows[2].accessIssue = 'not-found';
  rows[3].accessIssue = 'blocked';
  rows[3].nextRetryAt = new Date(NOW + 1).toISOString();
  rows[4].accessIssue = 'not-found';
  rows[4].githubId = null;
  rows[5].accessIssue = 'private';
  const activity = cache({ 'test/repo-0': behind(0) });
  const state = inspectHistoryState({ projects: rows }, activity, NOW);
  assert.equal(state.available, 1);
  assert.equal(state.metadata.total, 1);
  assert.equal(state.metadata.totalPending, 0);
  assert.deepEqual(state.extraMetadataPendingRepositories.sort(), ['test/repo-1', 'test/repo-2']);
});

test('星史 404 或明确屏蔽会触发一次仓库核验，今日已更新也核验，普通拒绝及限流不下架', async () => {
  const rows = projects(6);
  const activity = cache({});
  const at = new Date(NOW - 1000).toISOString(), retryAfter = new Date(NOW + DAY).toISOString();
  for (const p of rows) p.fetchedAt = new Date(NOW - 2000).toISOString();
  rows[4].fetchedAt = new Date(NOW).toISOString();
  rows[5].nextRetryAt = retryAfter;
  activity.status.historyUnavailable = { 'test/repo-0': retryAfter, 'test/repo-4': retryAfter };
  activity.status.historyAttempts = Object.fromEntries(['unavailable', 'blocked', 'forbidden', 'rate-limit', 'unavailable', 'blocked']
    .map((errorKind, i) => [rows[i].fullName, { githubId: rows[i].githubId, at, retryAfter, errorKind }]));
  const inspect = async () => inspectHistoryState({ projects: rows }, activity, NOW);
  const before = await inspect();
  assert.equal(before.available, 6);
  assert.equal(before.metadata.totalPending, 0);
  assert.deepEqual(before.pendingRepositories.filter(p => p.verifyMetadata).map(p => p.fullName).sort(), ['test/repo-0', 'test/repo-1']);
  for (const profile of ['hot', 'recovery']) {
    let calls = 0;
    const result = await runScheduledSync({ profile, inspect, now: () => NOW, report: () => {},
      fill: async () => ({ requests: 0, reason: 'cooldown-or-upstream-delay' }),
      collect: async options => {
        calls++;
        assert.deepEqual(options.metadataNames.slice().sort(), ['test/repo-0', 'test/repo-1']);
        return { requests: 2, unavailable: 2, failures: 0, exitCode: 1, retryAfter: profile === 'hot' ? at : null };
      } });
    assert.equal(calls, 1);
    assert.equal(result.exitCode, 0);
  }
  for (const row of rows) row.fetchedAt = new Date(NOW).toISOString();
  assert.ok((await inspect()).pendingRepositories.every(p => !p.verifyMetadata));
});

test('最旧日界的单仓库延迟不阻塞其余日界，失败项进入冷却且只消耗一次请求', async () => {
  const rows = projects(2);
  const activity = cache({ 'test/repo-0': behind(3), 'test/repo-1': behind(1) });
  const result = await fillStarHistory(rows, activity, { now: () => NOW,
    fetchImpl: async url => response(200, {}, url.includes('repo-0/') ? behind(3).weeks : weeks()) });
  assert.equal(result.requests, 2);
  assert.equal(result.updated, 1);
  assert.equal(result.failures, 1);
  assert.equal(result.after.pending, 1);
  assert.equal(result.after.cooldownPending, 1);
});

test('将调用方预留额度传入历史请求，批内达到预留值立即停止', async () => {
  let calls = 0;
  const result = await fillStarHistory(projects(4), cache({}), {
    token: 'test-token', now: () => NOW, quotaReserve: 100,
    fetchImpl: async () => response(200, {
      'x-ratelimit-remaining': String(102 - ++calls), 'x-ratelimit-reset': String((NOW + DAY) / 1000),
    }),
  });
  assert.equal(calls, 2);
  assert.equal(result.requests, 2);
  assert.equal(result.updated, 2);
  assert.equal(result.reason, 'rate-limit');
});

test('404 也计请求并触发全局额度保护，冷却期重入不重复累计上轮请求', async () => {
  const rows = projects(3);
  let calls = 0;
  const options = { now: () => NOW, quotaReserve: 100, token: 'test-token',
    fetchImpl: async () => {
      calls++;
      return response(404, { 'x-ratelimit-remaining': '100', 'x-ratelimit-reset': String((NOW + DAY) / 1000) });
    } };
  const first = await fillStarHistory(rows, cache({}), options);
  assert.equal(first.requests, 1);
  assert.equal(first.reason, 'rate-limit');
  assert.equal(first.after.cooldownPending, 1);
  assert.equal(first.after.retryablePending, 2);
  const second = await fillStarHistory(rows, first.activity, options);
  assert.equal(second.requests, 0);
  assert.equal(second.updated, 0);
  assert.equal(second.reason, 'rate-limit');
  assert.equal(calls, 1);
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

test('凌晨自动采集先补历史再采元数据，最后补新候选，共享请求预算', async () => {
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
  // 不传名单时采集器按全局最旧排序，容易优先选到长尾，重点缺口几乎不会推进。
  assert.deepEqual(seen.metadataNames, ['owner/live']);
});

test('旧状态未提供额外元数据名单时，兼容原有全量刷新行为', async () => {
  const current = { available: 100, pending: 0, staleWindow: false, cutoff: '2026-11-02T00:00:00.000Z',
    metadata: { pending: 0 }, metadataPendingRepositories: [] };
  let seen;
  await runScheduledSync({ profile: 'hot', inspect: async () => current, now: () => NOW, report: () => {},
    fill: async () => ({ requests: 0, reason: 'complete' }),
    collect: async options => { seen = options; return { requests: 1, exitCode: 0 }; },
  });
  assert.equal(seen.metadataNames, null);
});

test('增星与重点元数据已齐时，维护轮只更新额外缺口，名单为空不再重复采集', async () => {
  const current = { available: 100, pending: 0, staleWindow: false, cutoff: '2026-11-02T00:00:00.000Z',
    metadata: { pending: 0 }, metadataPendingRepositories: [] };
  const seen = [];
  for (const extraMetadataPendingRepositories of [['test/oldest', 'test/older'], []]) {
    await runScheduledSync({ profile: 'hot', now: () => NOW, report: () => {},
      inspect: async () => ({ ...current, extraMetadataPendingRepositories }),
      fill: async () => ({ requests: 0, reason: 'complete' }),
      collect: async options => { seen.push(options.metadataNames); return { requests: 2, exitCode: 0 }; },
    });
  }
  assert.deepEqual(seen, [['test/oldest', 'test/older']]);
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

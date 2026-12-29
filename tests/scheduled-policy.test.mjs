import test from 'node:test';
import assert from 'node:assert/strict';
import { planCapacity, coverageCompletion } from '../scripts/scheduled-policy.mjs';
import { readCoreQuota, runScheduledSync } from '../scripts/sync-scheduled.mjs';
import { syncData } from '../scripts/sync-github-data.mjs';

const NOW = Date.parse('2026-11-09T07:41:00Z');
const state = overrides => ({ available: 10342, pending: 0, staleWindow: false, cutoff: '2026-11-09T00:00:00.000Z', ...overrides });

test('额度探测只读已认证账户的 core 数据，缺失或不合理的余额须拒绝', async () => {
  const check = core => readCoreQuota({ token: 'fixture', fetchImpl: async (url, options) => {
    assert.equal(url, 'https://api.github.com/rate_limit');
    assert.equal(options.headers.Authorization, 'Bearer fixture');
    return Response.json({ resources: { core, search: { remaining: 9 } } });
  } });
  const quota = { remaining: 4100, reset: NOW / 1000, limit: 5000 };
  assert.deepEqual(await check(quota), { remaining: 4100, resetAt: new Date(NOW).toISOString(), limit: 5000 });
  await assert.rejects(check(null), /额度信息无效/);
  await assert.rejects(check({ ...quota, remaining: 5100 }), /额度信息无效/);
});

test('13741 个工程跨四个共享额度窗口接力，每次留余量且不采重复历史', async () => {
  const available = 13741;
  let pending = available;
  const counts = [];
  for (const [index, remaining] of [5000, 4100, 2500, 4100].entries()) {
    const now = Date.parse('2026-11-09T00:05:00Z') + index * 65 * 60000;
    const result = await runScheduledSync({ budget: 9000, now: () => now, report: () => {},
      inspect: async () => state({ available, pending, extraMetadataPendingRepositories: [] }),
      readQuota: async () => ({ remaining, resetAt: new Date(now + 3600000).toISOString() }),
      fill: async ({ maxRequests }) => {
        const requests = Math.min(maxRequests, pending);
        pending -= requests;
        return { requests, updated: requests, reason: pending ? 'request-budget' : 'complete' };
      },
      collect: async () => assert.fail('无待更新元数据'),
    });
    assert.ok(result.requests <= Math.min(4600, remaining - 100));
    assert.equal(result.capacityAfter.effectiveBudget, result.effectiveBudget - result.requests);
    assert.equal(result.coverageComplete, index === 3);
    counts.push(result.requests);
  }
  assert.deepEqual(counts, [4600, 4000, 2400, 2741]);
  assert.equal(pending, 0);
});

test('轮前查询剩余额度，实时缩减预算，预检失败时不盲发请求', async () => {
  const inputs = [];
  for (const remaining of [250, 90, null]) {
    const result = await runScheduledSync({ inspect: async () => state({pending: 9000}), now: () => NOW, report: () => {},
      readQuota: async () => {
        if (remaining === null) throw new Error('offline');
        return { remaining, resetAt: new Date(NOW + 600000).toISOString() };
      },
      fill: async options => {
        inputs.push([options.maxRequests,options.quotaReserve]);
        return { requests: options.maxRequests, reason: 'request-budget' };
      },
      collect: async () => assert.fail('无可用余量不应采元数据'),
    });
    assert.equal(result.requests, remaining === 250 ? 150 : 0);
    assert.equal(result.capacityAfter.effectiveBudget, 0);
    if (remaining !== 250) assert.equal(result.status, 'blocked');
  }
  assert.deepEqual(inputs, [[150,100]]);
});

test('全量历史积压时主任务和补偿都优先补历史，不为每个缺口重复拉元数据', async () => {
  const backlog = state({ pending: 9676, retryablePending: 9638, metadata: {pending: 3139},
    metadataPendingRepositories: [{fullName:'a/priority'}], pendingRepositories: [{fullName:'a/normal'}] });
  for (const profile of ['hot','recovery']) {
    const result = await runScheduledSync({ profile, inspect: async () => backlog, now: () => NOW, report: () => {},
      fill: async options => { assert.equal(options.maxRequests, 4600); return {requests: 4600, reason:'request-budget'}; },
      collect: async () => assert.fail('增星额度不能被重复的元数据请求占用'),
    });
    assert.equal(result.requests, 4600);
  }
});

test('已补齐历史的维护轮同批核验重点和其他元数据，合计最多 3000 条', async () => {
  for (const count of [1500, 3500]) {
    const extra = Array.from({ length: count }, (_, i) => 'a/tail' + i);
    const current = state({ metadata: { pending: 2 }, metadataPendingRepositories: [
      { fullName: 'a/priority' }, { fullName: 'a/cooling', retryAt: new Date(NOW + 60000).toISOString() },
    ], extraMetadataPendingRepositories: extra });
    const result = await runScheduledSync({ profile: 'hot', inspect: async () => current, now: () => NOW, report: () => {},
      fill: async () => ({ requests: 0, reason: 'complete' }),
      collect: async options => {
        assert.equal(options.budget, 3000);
        assert.equal(options.limit, 3000);
        assert.equal(options.discover, false);
        assert.deepEqual(options.metadataNames, ['a/priority', ...extra]);
        return { requests: Math.min(options.budget, options.metadataNames.length), exitCode: 0 };
      },
    });
    assert.equal(result.requests, Math.min(count + 1, 3000));
  }
});

test('真实采集队列先核验重点再采更旧的普通工程，保留 core 余量且不挤占历史缺口', async () => {
  const projects = ['a/oldest', 'a/older', 'a/priority'].map((fullName, i) => ({
    fullName, availability: 'available', stars: 2000, fetchedAt: new Date(NOW - (4 - i) * 86400000).toISOString(),
  }));
  for (const pending of [0, 1]) {
    const current = state({ pending, metadata: { pending: 1 }, metadataPendingRepositories: [{ fullName: 'a/priority' }],
      extraMetadataPendingRepositories: ['a/oldest', 'a/older'] });
    const seen = [];
    const result = await runScheduledSync({ profile: 'hot', inspect: async () => current, now: () => NOW, report: () => {},
      readQuota: async () => ({ remaining: 102, resetAt: new Date(NOW + 3600000).toISOString() }),
      fill: async () => ({ requests: 0, reason: pending ? 'upstream-error' : 'complete' }),
      collect: async options => {
        if (pending) assert.deepEqual(options.metadataNames, ['a/priority']);
        const outcome = await syncData({ ...options, snapshot: { projects }, now: () => new Date(NOW).toISOString(),
          fetchImpl: async url => {
            const fullName = new URL(url).pathname.slice('/repos/'.length);
            seen.push(fullName);
            return Response.json({ full_name: fullName, stargazers_count: 2000, created_at: '2026-01-01T00:00:00Z' });
          },
        });
        return { requests: outcome.snapshot.sync.requests, exitCode: outcome.exitCode };
      },
    });
    assert.deepEqual(seen, pending ? ['a/priority'] : ['a/priority', 'a/oldest']);
    assert.equal(result.requests, seen.length);
  }
});

test('白天和晚间只用空闲预算搜索今日公开工程，保留凌晨队列并为新增工程补历史', async () => {
  for (const profile of ['hot', 'recovery']) {
    const now = Date.parse('2026-11-09T09:15:00Z');
    const current = state({ extraMetadataPendingRepositories: [], metadata: { pending: 0, totalPending: 0, retryablePending: 0 } });
    const queued = { fullName: 'test/yesterday', createdAt: '2026-11-08T15:59:59Z' };
    const coverage = { discovery: [{ id: 'recent-3' }], discoveryAt: '2026-11-08T23:00:00Z' };
    const item = (id, created_at, extra) => ({ id, created_at, full_name: 'test/repo' + id, stargazers_count: 12, ...extra });
    let searched = false;
    const result = await runScheduledSync({ profile, inspect: async () => current, now: () => now, report: () => {},
      readQuota: async () => ({ remaining: 103, resetAt: new Date(now + 3600000).toISOString() }),
      collect: async options => {
        assert.equal(options.budget, 1);
        assert.equal(options.maxNewRepositories, 2);
        assert.equal(options.translate, false);
        const outcome = await syncData({ ...options, snapshot: { projects: [], discoveryQueue: [queued], coverage },
          now: () => new Date(now).toISOString(), fetchImpl: async url => {
            assert.equal(searched, false);
            searched = true;
            assert.equal(new URL(url).searchParams.get('q'), 'created:>=2026-11-08T16:00:00Z is:public');
            return Response.json({ total_count: 5, items: [item(1, queued.createdAt),
              item(2, '2026-11-08T16:00:00Z', { private: true }), item(3, '2026-11-08T16:00:00Z'),
              item(4, '2026-11-09T01:01:00Z'), item(5, '2026-11-09T02:01:00Z')] });
          } });
        const saved = outcome.snapshot;
        assert.deepEqual(saved.projects.map(p => p.githubId), [3, 4]);
        assert.deepEqual(saved.discoveryQueue, [queued]);
        assert.deepEqual(saved.coverage.discovery, coverage.discovery);
        assert.equal(saved.coverage.discoveryAt, coverage.discoveryAt);
        current.lastDaytimeDiscoveryAt = saved.coverage.daytimeDiscovery.attemptedAt;
        return { requests: saved.sync.requests, admitted: saved.coverage.discoveryAdmission.admitted, exitCode: outcome.exitCode };
      },
      fill: async options => {
        if (searched) assert.equal(options.maxRequests, 2);
        return { requests: searched ? 2 : 0, reason: 'complete' };
      } });
    assert.equal(result.requests, 3);
    assert.equal(result.usableRemaining, 0);
    assert.equal(result.exitCode, 0);
  }
});

test('存在待更新工程、冷却窗口未过或额度不足时不发起额外搜索', async () => {
  const metadata = { pending: 0, totalPending: 0, retryablePending: 0 };
  for (const extra of [{ pending: 1 }, { metadata: { ...metadata, totalPending: 3, retryablePending: 3 } },
    { lastDaytimeDiscoveryAt: new Date(NOW - 3600000).toISOString() }, { budget: 1 }, { staleWindow: true }]) {
    const current = state({ metadata, extraMetadataPendingRepositories: [], ...extra });
    await runScheduledSync({ budget: extra.budget, inspect: async () => current, now: () => NOW, report: () => {},
      fill: async () => ({ requests: 0, reason: 'complete' }),
      collect: async () => assert.fail('不应额外发现') });
  }
});

test('新工程搜索没有返回结果也记录检查时刻，保留上一次有效工程采样时间', async () => {
  const fetchedAt = '2026-11-09T00:00:00Z';
  const result = await syncData({ snapshot: { projects: [], fetchedAt }, now: () => new Date(NOW).toISOString(),
    discover: true, discoveryPages: 1, discoveryPriority: 'today', metadataNames: [], budget: 1,
    fetchImpl: async () => Response.json({ items: [], total_count: 0 }) });
  assert.equal(result.exitCode, 0);
  assert.equal(result.snapshot.fetchedAt, fetchedAt);
  assert.equal(result.snapshot.coverage.daytimeDiscovery.attemptedAt, new Date(NOW).toISOString());
});

test('补偿元数据收到限流后不再启动增星请求', async () => {
  const current = state({pending: 1,metadata: {pending: 1},metadataPendingRepositories: [{fullName:'a/one'}]});
  const result = await runScheduledSync({profile:'recovery',inspect: async () => current, now: () => NOW, report: () => {},
    collect: async options => {
      assert.equal(options.coreReserve, 100);
      return {requests: 1, retryAfter: new Date(NOW+600000).toISOString()};
    },
    fill: async () => assert.fail('元数据阶段已限流'),
  });
  assert.equal(result.status,'blocked');
  assert.equal(result.requests,1);
});

test('全量增星和元数据的维护预算按北京时间八个窗口计算', () => {
  const p = planCapacity(state(), { now: NOW });
  assert.equal(p.historyWindows, 8);
  assert.equal(p.capacity, 36800);
  assert.equal(p.demand, 22753);          // ceil(10342 × 2 × 1.1)，历史与元数据两个轴
  assert.equal(p.requiredWindows, 5);
  assert.equal(p.discoveryLimit, 250);
  assert.equal(p.capacityStatus, 'sufficient');
  assert.equal(p.finalHistoryRound, true);
});

test('旧三天轮转状态也按全部可用工程预算，三轮不足以安全完成每日全量增星', () => {
  const full = planCapacity(state({ available: 13741, required: 3666, rotating: 2929, pending: 9676 }), { now: NOW });
  assert.equal(full.required, 13741);
  assert.equal(full.historyWindowsNeeded, 4);
  assert.equal(full.requiredWindows, 7);
  assert.equal(full.capacityStatus, 'sufficient');
  assert.equal(full.toleratedPending, 137);
});

test('今天能不能收齐：两个轴的剩余工作一起跟剩余窗口容量比较', () => {
  const tight = planCapacity(state({ pending: 3000, metadata: { pending: 3000 } }), { now: NOW });
  assert.equal(tight.remainingWork, 6000);
  assert.equal(tight.remainingCapacity, 4600);
  assert.equal(tight.canFinishToday, false);
  const roomy = planCapacity(state({ pending: 100, metadata: { pending: 100 } }), { now: Date.parse('2026-11-09T00:10:00Z') });
  assert.equal(roomy.remainingWork, 200);
  assert.equal(roomy.remainingCapacity, 36800);
  assert.equal(roomy.canFinishToday, true);
});

test('历史积压超过1%时暂停扩样，其余按可用额度判断', () => {
  assert.equal(planCapacity(state({ pending: 200 }), { now: NOW }).discoveryLimit, 0);
  // 超过名义容量只影响维护 SLO 判定，扩样闸门改由真实空闲额度决定，不再永久归零。
  const over = planCapacity(state({ available: 18000 }), { now: NOW });
  assert.equal(over.requiredWindows, 9);
  assert.equal(over.capacityStatus, 'insufficient');
  assert.equal(over.headroom, 4600);
  assert.equal(over.discoveryLimit, 250);
});

test('空闲额度被维护需求吃掉时关闭扩样', () => {
  const busy = planCapacity(state({ available: 1000, metadata: { pending: 1200 },
    quota: { remaining: 1000, resetAt: new Date(NOW + 60000).toISOString() } }), { now: NOW });
  assert.equal(busy.effectiveBudget, 900);
  assert.equal(busy.idleQuota, 900);
  assert.equal(busy.maintenanceNeed, 900);       // 元数据验收与历史缺口一起计入
  assert.equal(busy.discoveryLimit, 0);
  assert.equal(busy.discoveryReason, 'quota-busy');
});

test('冷却项不阻塞覆盖完成，也不再挡住发现闸门', () => {
  const cooled = state({ available: 1000, required: 500, pending: 2, retryablePending: 0, cooldownPending: 2 });
  const completion = coverageCompletion(cooled);
  assert.equal(completion.complete, true);         // 冷却项不算未完成工作
  assert.equal(completion.pending, 2);             // 仍如实披露
  assert.equal(completion.cooldownPending, 2);
  const capacity = planCapacity(cooled, { now: NOW });
  assert.equal(capacity.retryablePending, 0);
  assert.equal(capacity.remainingWork, 0);
  assert.equal(capacity.discoveryLimit, 250);      // 不再因两个冷却项判成 history-pending
});

test('容量预检只作预警，不再否决 complete', async () => {
  const current = state({ available: 18000, pending: 0 });
  const r = await runScheduledSync({ now: () => NOW, inspect: async () => current, report: () => {},
    fill: async () => ({ requests: 0, reason: 'complete', after: current }),
    collect: async () => ({ requests: 0, exitCode: 0 }) });
  assert.equal(r.capacityAfter.capacityStatus, 'insufficient');
  assert.equal(r.status, 'complete');                            // 但验收已完成，不能因此判 partial
});

test('有效响应头额度进一步收缩当轮预算，过期额度不继续阻塞', () => {
  const quota = { remaining: 150, resetAt: new Date(NOW + 60000).toISOString() };
  assert.equal(planCapacity(state({ quota }), { now: NOW }).effectiveBudget, 50);
  assert.equal(planCapacity(state({ quota }), { now: NOW + 120000 }).effectiveBudget, 4600);
});

test('剩余额度不足安全余量时不请求网络，也不误报覆盖完成', async () => {
  const current = state({ pending: 2, quota: { remaining: 50, resetAt: new Date(NOW + 60000).toISOString() } });
  const r = await runScheduledSync({ now: () => NOW, inspect: async () => current, report: () => {},
    fill: async () => assert.fail('额度不足不应调用补齐'), collect: async () => assert.fail('额度不足不应采元数据') });
  assert.equal(r.requests, 0);
  assert.equal(r.status, 'blocked');
  assert.equal(r.coverageComplete, false);
  assert.equal(r.exitCode, 2);
});

test('预算用尽但未补齐时进程成功与覆盖完成分别记录，末轮给出未完成退出码', async () => {
  for (const [clock, expectedCode] of [[NOW, 2], [Date.parse('2026-11-09T00:05:00Z'), 0]]) {
    let current = state({ available: 3, pending: 3 });
    const r = await runScheduledSync({ budget: 2, now: () => clock, inspect: async () => current, report: () => {},
      fill: async () => { const before = current; current = state({ available: 3, pending: 1 }); return { requests: 2, reason: 'request-budget', before, after: current }; },
      collect: async () => assert.fail('预算已用尽') });
    assert.equal(r.exitCode, expectedCode);
    assert.equal(r.status, 'partial');
    assert.equal(r.coverageComplete, false);
    assert.equal(r.completion.pending, 1);
  }
});

test('发现限速传至真实采集选项，大量缺口时仍可复核元数据但关闭发现和打捞', async () => {
  for (const pending of [0, 200]) {
    const current = state({ pending });
    await runScheduledSync({ profile: 'full', harvest: true, now: () => NOW, inspect: async () => current, report: () => {},
      fill: async () => ({ requests: 0, reason: pending ? 'cooldown-or-upstream-delay' : 'complete', after: current }),
      collect: async o => { assert.equal(o.maxNewRepositories, pending ? 0 : 250); assert.equal(o.discover, !pending); assert.equal(o.harvest, !pending); return { requests: 0, exitCode: 0 }; } });
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { planCapacity, coverageCompletion } from '../scripts/scheduled-policy.mjs';
import { runScheduledSync } from '../scripts/sync-scheduled.mjs';

const NOW = Date.parse('2026-11-09T02:16:00Z');
const state = overrides => ({ available: 10342, pending: 0, staleWindow: false, cutoff: '2026-11-09T00:00:00.000Z', ...overrides });

test('双轴维护需求：一次完整历史刷新加一次元数据验收，超出三个窗口的日预算', () => {
  const p = planCapacity(state(), { now: NOW });
  assert.equal(p.historyWindows, 3);
  assert.equal(p.capacity, 13800);
  assert.equal(p.demand, 22753);          // ceil(10342 × 2 × 1.1)，历史与元数据两个轴
  assert.equal(p.requiredWindows, 5);     // 3 窗口的日预算不足
  assert.equal(p.discoveryLimit, 250);
  assert.equal(p.capacityStatus, 'insufficient');
  assert.equal(p.finalHistoryRound, true);
});

test('分层后双轴需求回到三窗口容量以内', () => {
  // 11,121 个样本里只有约 2,095 个需要每天补齐，其余按 3 天轮转。
  const tiered = planCapacity(state({ available: 11121, required: 2095, rotating: 3009, pending: 0 }), { now: NOW });
  assert.equal(tiered.required, 2095);
  assert.equal(tiered.rotating, 3009);
  assert.equal(tiered.demand, 11229);          // ceil((2095 + 3009) × 2 × 1.1)
  assert.equal(tiered.capacityStatus, 'sufficient');
  assert.equal(tiered.requiredWindows, 3);
  assert.equal(tiered.toleratedPending, 20);   // 1% 基准改为每日必需集合
});

test('今天能不能收齐：两个轴的剩余工作一起跟剩余窗口容量比较', () => {
  const tight = planCapacity(state({ pending: 3000, metadata: { pending: 3000 } }), { now: NOW });
  assert.equal(tight.remainingWork, 6000);
  assert.equal(tight.remainingCapacity, 4600);   // 10:16 已无后续维护窗口
  assert.equal(tight.canFinishToday, false);
  const roomy = planCapacity(state({ pending: 100, metadata: { pending: 100 } }), { now: Date.parse('2026-11-09T00:10:00Z') });
  assert.equal(roomy.remainingWork, 200);
  assert.equal(roomy.remainingCapacity, 13800);  // 08:10 时还剩三个窗口
  assert.equal(roomy.canFinishToday, true);
});

test('历史积压超过1%时不再扩大样本，样本规模不再由三窗口记账封顶', () => {
  assert.equal(planCapacity(state({ pending: 200 }), { now: NOW }).discoveryLimit, 0);
  // 超过名义容量只影响维护 SLO 判定，扩样闸门改由真实空闲额度决定，不再永久归零。
  const over = planCapacity(state({ available: 13000 }), { now: NOW });
  assert.equal(over.requiredWindows, 7);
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
  const current = state({ available: 13000, pending: 0 });
  const r = await runScheduledSync({ now: () => NOW, inspect: async () => current, report: () => {},
    fill: async () => ({ requests: 0, reason: 'complete', after: current }),
    collect: async () => ({ requests: 0, exitCode: 0 }) });
  assert.equal(r.capacityAfter.capacityStatus, 'insufficient');  // 双轴口径下长期不足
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

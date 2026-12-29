import { HISTORY_TIMES, hasRetryThisWindow, metadataPending } from './recovery-policy.mjs';
export const CORE_RESERVE = 100;
export const ROUND_BUDGET = 4600;

export function planCapacity(state, { budget = ROUND_BUDGET, now = Date.now(), historyTimes = HISTORY_TIMES,
  maxNewPerRound = 250, retryFraction = 0.1, quotaReserve = CORE_RESERVE, maintenanceBudget = ROUND_BUDGET,
  roundRemaining = budget } = {}) {
  if (!Number.isSafeInteger(budget) || budget < 1 || !Number.isSafeInteger(maxNewPerRound) || maxNewPerRound < 0
    || !Number.isSafeInteger(roundRemaining) || roundRemaining < 0
    || !Number.isFinite(retryFraction) || retryFraction < 0 || retryFraction > 1 || !Number.isSafeInteger(maintenanceBudget) || maintenanceBudget < 1
    || !Number.isSafeInteger(state.available) || !Number.isSafeInteger(state.pending) || state.pending < 0 || state.pending > state.available
    || !historyTimes.length || new Set(historyTimes).size !== historyTimes.length
    || historyTimes.some(t => !/^\d{2}:\d{2}$/.test(t) || Number(t.slice(0, 2)) > 23 || Number(t.slice(3)) > 59)) {
    throw new Error('无效的历史容量配置');
  }
  budget = Math.min(budget, ROUND_BUDGET);
  maintenanceBudget = Math.min(maintenanceBudget, ROUND_BUDGET);
  const minutes = historyTimes.map(t => Number(t.slice(0, 2)) * 60 + Number(t.slice(3))).sort((a, b) => a - b);
  const available = state.available;
  const required = available;
  // 冷却中的缺口（404/403/451 停用期）本轮做不了，不算待办也不阻塞发现与验收。
  const retryablePending = Number.isSafeInteger(state.retryablePending) ? state.retryablePending : state.pending;
  const capacity = maintenanceBudget * minutes.length;
  // 预估先采全量历史，再刷新全部元数据的成本。验收时另行披露未到重试时间的缺口。
  const historyWindowsNeeded = Math.ceil(required * (1 + retryFraction) / maintenanceBudget);
  const demand = Math.ceil(required * 2 * (1 + retryFraction));
  const quota = state.quota;
  const quotaActive = quota && Date.parse(quota.resetAt) > now && Number.isSafeInteger(quota.remaining);
  const effectiveBudget = Math.min(budget, roundRemaining, quotaActive ? Math.max(0, quota.remaining - quotaReserve) : budget);
  const local = new Date(now + 8 * 3600000);
  const currentMinute = local.getUTCHours() * 60 + local.getUTCMinutes();
  const futureWindows = minutes.filter(m => m > currentMinute).length;
  const windowsRemaining = currentMinute < minutes[0] ? minutes.length : 1 + futureWindows;
  const remainingCapacity = currentMinute < minutes[0] ? capacity : effectiveBudget + futureWindows * maintenanceBudget;
  // "今天能不能收齐"：两个轴的剩余工作一起跟剩余窗口容量比较，而不是只看历史缺口。
  const pendingMetadata = state.metadata?.retryablePending ?? metadataPending(state);
  const remainingWork = retryablePending + pendingMetadata;
  const canFinishToday = !state.staleWindow && remainingWork <= remainingCapacity;
  // 本窗口先扣掉历史与元数据缺口，剩余请求才可用于发现新工程。
  const idleQuota = effectiveBudget;
  // 凌晨每轮最多处理 3000 个工程，超出部分交给下一轮，空闲请求可用于常规发现。
  const maintenanceNeed = Math.min(idleQuota, (state.pending || 0) + Math.min(3000, pendingMetadata));
  const headroom = Math.max(0, idleQuota - maintenanceNeed);
  // 个别接口延迟不能永久冻结候选发现；超过1%缺口或日界未齐时仍先消化积压。
  const toleratedPending = Math.floor(required * 0.01);
  const historyPending = available > 0 && (state.staleWindow || retryablePending > toleratedPending);
  const discoveryLimit = !historyPending ? Math.min(maxNewPerRound, headroom, Math.floor(effectiveBudget / 2)) : 0;
  return { available, required, historyWindowsNeeded, pending: state.pending, queuedCandidates: state.queuedCandidates || 0, budget, effectiveBudget,
    historyWindows: minutes.length, maintenanceBudget, windowsRemaining, capacity, remainingCapacity, demand,
    requiredWindows: Math.ceil(demand / maintenanceBudget), capacityStatus: demand <= capacity ? 'sufficient' : 'insufficient',
    pendingFitsRemaining: retryablePending <= remainingCapacity,
    retryFraction, discoveryLimit, toleratedPending, idleQuota, maintenanceNeed, headroom,
    remainingWork, canFinishToday, retryablePending,
    recentDiscoveryNeeded: (state.boards || []).some(b => b.id === 'threeDay' && b.candidates === 0),
    discoveryReason: historyPending ? 'history-pending' : !headroom ? 'quota-busy' : state.pending ? 'bounded-history-gaps' : 'bounded',
    finalHistoryRound: currentMinute >= minutes.at(-1) };
}

export function coverageCompletion(state, now = Date.now()) {
  // 统计日内能重试的缺口继续等待补采。跨日冷却项保留实际缺口数。
  const retryable = Number.isSafeInteger(state.retryablePending) ? state.retryablePending : state.pending;
  const complete = !state.staleWindow && retryable === 0 && !hasRetryThisWindow(state, now);
  return { status: complete ? 'complete' : 'partial', complete, cutoff: state.cutoff,
    available: state.available, pending: state.pending, retryablePending: retryable, staleWindow: state.staleWindow,
    cooldownPending: state.cooldownPending || 0, boards: state.boards || [], queuedCandidates: state.queuedCandidates || 0 };
}

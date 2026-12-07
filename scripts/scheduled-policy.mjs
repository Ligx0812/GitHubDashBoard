const DEFAULT_TIMES = ['08:05', '09:10', '10:15'];

export function planCapacity(state, { budget = 4600, now = Date.now(), historyTimes = DEFAULT_TIMES,
  maxNewPerRound = 250, retryFraction = 0.1, quotaReserve = 100, maintenanceBudget = 4600 } = {}) {
  if (!Number.isSafeInteger(budget) || budget < 1 || !Number.isSafeInteger(maxNewPerRound) || maxNewPerRound < 0
    || !Number.isFinite(retryFraction) || retryFraction < 0 || retryFraction > 1 || !Number.isSafeInteger(maintenanceBudget) || maintenanceBudget < 1
    || !Number.isSafeInteger(state.available) || !Number.isSafeInteger(state.pending) || state.pending < 0 || state.pending > state.available
    || !historyTimes.length || new Set(historyTimes).size !== historyTimes.length
    || historyTimes.some(t => !/^\d{2}:\d{2}$/.test(t) || Number(t.slice(0, 2)) > 23 || Number(t.slice(3)) > 59)) {
    throw new Error('无效的历史容量配置');
  }
  const minutes = historyTimes.map(t => Number(t.slice(0, 2)) * 60 + Number(t.slice(3))).sort((a, b) => a - b);
  const available = state.available;
  // 当日验收只覆盖每日必需集合（能进榜的工程 + 近 30 天新建）；长尾按 3 天分区轮转，
  // 单独计入维护需求而不是验收缺口。缺省（老状态文件）回退到全量，保持向后兼容。
  const required = Number.isSafeInteger(state.required) && state.required >= 0 ? state.required : available;
  const rotating = Number.isSafeInteger(state.rotating) && state.rotating >= 0 ? state.rotating : 0;
  // 冷却中的缺口（404/403/451 停用期）本轮做不了，不算待办也不阻塞发现与验收。
  const retryablePending = Number.isSafeInteger(state.retryablePending) ? state.retryablePending : state.pending;
  const capacity = maintenanceBudget * minutes.length;
  // 维护 SLO 覆盖两个轴：一次完整历史刷新 + 一次元数据验收，再统一留重试余量。
  const demand = Math.ceil((required + rotating) * 2 * (1 + retryFraction));
  const quota = state.quota;
  const quotaActive = quota && Date.parse(quota.resetAt) > now && Number.isSafeInteger(quota.remaining);
  const effectiveBudget = quotaActive ? Math.min(budget, Math.max(0, quota.remaining - quotaReserve)) : budget;
  const local = new Date(now + 8 * 3600000);
  const currentMinute = local.getUTCHours() * 60 + local.getUTCMinutes();
  const futureWindows = minutes.filter(m => m > currentMinute).length;
  const windowsRemaining = currentMinute < minutes[0] ? minutes.length : 1 + futureWindows;
  const remainingCapacity = currentMinute < minutes[0] ? capacity : effectiveBudget + futureWindows * maintenanceBudget;
  // "今天能不能收齐"：两个轴的剩余工作一起跟剩余窗口容量比较，而不是只看历史缺口。
  const remainingWork = retryablePending + (state.metadata?.pending || 0);
  const canFinishToday = !state.staleWindow && remainingWork <= remainingCapacity;
  // 扩样闸门按"真实空闲额度"算：本窗口可用请求先扣掉维护需求（历史缺口 + 元数据验收），
  // 余下的才允许用来接纳新样本。不再由三窗口名义容量推导 headroom——那会让样本规模被
  // 记账口径封顶（available 超过 capacity/1.1 时发现永久归零），而不是被真实额度约束。
  const idleQuota = quotaActive ? effectiveBudget : budget;
  const maintenanceNeed = Math.min(idleQuota, (state.pending || 0) + (state.metadata?.pending || 0));
  const headroom = Math.max(0, idleQuota - maintenanceNeed);
  // 个别接口延迟不能永久冻结候选发现；超过1%缺口或日界未齐时仍先消化积压。
  const toleratedPending = Math.floor(required * 0.01);
  const historyPending = available > 0 && (state.staleWindow || retryablePending > toleratedPending);
  const discoveryLimit = !historyPending ? Math.min(maxNewPerRound, headroom, Math.floor(effectiveBudget / 2)) : 0;
  return { available, required, rotating, pending: state.pending, queuedCandidates: state.queuedCandidates || 0, budget, effectiveBudget,
    historyWindows: minutes.length, maintenanceBudget, windowsRemaining, capacity, remainingCapacity, demand,
    requiredWindows: Math.ceil(demand / maintenanceBudget), capacityStatus: demand <= capacity ? 'sufficient' : 'insufficient',
    pendingFitsRemaining: retryablePending <= remainingCapacity,
    retryFraction, discoveryLimit, toleratedPending, idleQuota, maintenanceNeed, headroom,
    remainingWork, canFinishToday, retryablePending,
    recentDiscoveryNeeded: (state.boards || []).some(b => b.id === 'threeDay' && b.candidates === 0),
    discoveryReason: historyPending ? 'history-pending' : !headroom ? 'quota-busy' : state.pending ? 'bounded-history-gaps' : 'bounded',
    finalHistoryRound: currentMinute >= minutes.at(-1) };
}

export function coverageCompletion(state) {
  // 冷却项保留在待补披露里，但不阻塞覆盖完成：否则一个永久 404/403 就能让当天永远不完整。
  const retryable = Number.isSafeInteger(state.retryablePending) ? state.retryablePending : state.pending;
  const complete = !state.staleWindow && retryable === 0;
  return { status: complete ? 'complete' : 'partial', complete, cutoff: state.cutoff,
    available: state.available, pending: state.pending, retryablePending: retryable, staleWindow: state.staleWindow,
    cooldownPending: state.cooldownPending || 0, boards: state.boards || [], queuedCandidates: state.queuedCandidates || 0 };
}

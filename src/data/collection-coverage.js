import { selectBusinessProjects } from './business-verticals.js';

const DAY = 86_400_000;
const BEIJING = 8 * 3_600_000;

// 工程基础信息按北京时间自然日更新，独立于 GitHub 增星历史的统计窗口。
export const metadataDayStart = now => Math.floor((now + BEIJING) / DAY) * DAY - BEIJING;

export function historyTiers(available, now = Date.now()) {
  const business = new Set(['ecommerce', 'livecommerce'].flatMap(id =>
    selectBusinessProjects(available, { business: id, now })));
  const priority = available.filter(p => business.has(p)
    || (p.createdAt && now - Date.parse(p.createdAt) <= 30 * DAY)
    || p.weekAdded >= 100 || p.prevWeekAdded >= 100
    || p.activityWindowEnd === null || p.weekAdded === null);
  return { daily: available, priority };
}

export function metadataTotals(available, now) {
  const cutoff = metadataDayStart(now);
  const pending = available.filter(p => {
    const sampled = Date.parse(p.fetchedAt);
    return !(sampled >= cutoff && sampled <= now) || !p.createdAt;
  });
  return { pending, metrics: { cutoff: new Date(cutoff).toISOString(), total: available.length, totalPending: pending.length } };
}

export function metadataCoverage(available, now) {
  const { priority } = historyTiers(available, now);
  const { pending, metrics } = metadataTotals(available, now);
  const prioritySet = new Set(priority);
  const priorityPending = pending.filter(p => prioritySet.has(p));
  // 兼容已有采集日志的重点集合计数。total 和 totalPending 均以全目录为分母。
  return { prioritySet, priorityPending, pending, metrics: { ...metrics,
    available: priority.length, eligible: priority.length - priorityPending.length, pending: priorityPending.length } };
}

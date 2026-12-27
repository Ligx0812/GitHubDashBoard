// "当前完整统计日是否已覆盖"的唯一判据，与补历史共用同一实现。
import { coversLatestWindow } from '../src/data/star-activity.js';

const MINUTE = 60000;
const DAY = 86400000;
// 补偿计划里保留的缺口样本条数；完整数量见 pendingRepositoryCount / pending。
const CANDIDATE_SAMPLE = 200;
export const HISTORY_TIMES = ['08:05', '09:10', '10:15', '11:20', '12:25', '13:30', '14:35', '15:40'];
export const REGULAR_TIMES = ['00:05', '01:10', '02:15', '03:20', '05:30', ...HISTORY_TIMES];

export function hasRetryThisWindow(state, now) {
  const end = (Math.floor(now / DAY) + 1) * DAY;
  return (state.pendingRepositories || []).some(p => {
    const retry = Date.parse(p.retryAt);
    return retry > now && retry < end;
  });
}

export function planRecovery(state, { now = Date.now(), previous = null, lastStartedAt = null,
  attempted = false, before = null, regularTimes = REGULAR_TIMES } = {}) {
  const target = new Date(Math.floor(now / DAY) * DAY).toISOString();
  const targetMs = Date.parse(target);
  const sameDay = previous?.target === target;
  const attemptCount = (sameDay ? previous.attemptCount || 0 : 0) + Number(attempted);
  // 冷却中的缺口（404/403/451 停用期）保留披露，但不否决当日验收：
  // 否则一个永久被拒的仓库会让 status 连续七天为 overdue，守护与告警一起空转。
  const retryablePending = Number.isSafeInteger(state.retryablePending) ? state.retryablePending : state.pending;
  // 判定"当前统计日是否已完整覆盖"与补历史用的判据同源（coversLatestWindow）：
  // 日界由接口周时间戳锚定，不能假定 UTC 零点，否则非零点锚点会永远停在 overdue。
  const historyComplete = !state.staleWindow && retryablePending === 0 && !hasRetryThisWindow(state, now) && coversLatestWindow(state.cutoff, now);
  const metadataComplete = !(state.metadata?.pending > 0);
  const complete = historyComplete && metadataComplete;
  const remainingWork = state.pending + (state.metadata?.pending || 0);
  const previousWork = before ? before.pending + (before.metadata?.pending || 0) : sameDay ? previous.remainingWork : remainingWork;
  const stalledAttempts = attempted ? remainingWork < previousWork ? 0 : (sameDay ? previous.stalledAttempts || 0 : 0) + 1
    : sameDay ? previous.stalledAttempts || 0 : 0;
  const lastHistoryMinute = Math.max(...regularTimes.filter(t => Number(t.slice(0, 2)) >= 8).map(toMinutes));
  const deadlineAt = new Date(targetMs + (lastHistoryMinute - 480 + 65) * MINUTE).toISOString();
  const common = { target, firstObservedAt: sameDay ? previous.firstObservedAt : new Date(now).toISOString(),
    checkedAt: new Date(now).toISOString(), deadlineAt, complete, historyComplete, metadataComplete, metadata: state.metadata || null, attemptCount, stalledAttempts, remainingWork,
    windowEnd: state.cutoff || null, required: state.available, priorityRequired: state.priorityRequired ?? null,
    quota: state.quota || null, retryAfter: state.retryAfter || null,
    cooldownPending: state.cooldownPending ?? 0, retryablePending,
    lastRun: sameDay ? previous.lastRun || null : null,
    pending: state.pending, available: state.available, queuedCandidates: state.queuedCandidates || 0,
    boards: state.boards || [], overdue: !complete && now >= Date.parse(deadlineAt) };
  if (complete) return { ...common, status: 'complete', nextRunAt: null, due: false, reason: 'current-window-complete' };

  // 末轮之前由主任务接力，补偿不占用主任务前的 65 分钟窗口。
  let next = Math.max(now, Date.parse(deadlineAt));
  const reasons = [];
  const defer = (value, reason) => { if (Number.isFinite(value) && value > next) { next = value; reasons.push(reason); } };
  defer(Date.parse(lastStartedAt) + 65 * MINUTE, 'minimum-interval');
  if (sameDay && !attempted) defer(Date.parse(previous.nextRunAt), 'scheduled-retry');
  if (attempted) defer(now + 65 * 2 ** Math.min(Math.max(0, stalledAttempts - 1), 2) * MINUTE, 'backoff');
  defer(Date.parse(state.retryAfter), 'upstream-retry-after');
  if (state.quota?.remaining <= 100) defer(Date.parse(state.quota.resetAt) + MINUTE, 'quota-reset');
  const candidates = [...(state.pendingRepositories || []), ...(state.metadataPendingRepositories || [])];
  if (candidates.length && !candidates.some(p => p.verifyMetadata || !(Date.parse(p.retryAt) > now))) {
    defer(Math.min(...candidates.map(p => Date.parse(p.retryAt))), 'repository-cooldown');
  }
  const localDay = Math.floor((next + 480 * MINUTE) / DAY) * DAY - 480 * MINUTE;
  const upcoming = regularTimes.flatMap(t => [localDay + toMinutes(t) * MINUTE, localDay + DAY + toMinutes(t) * MINUTE])
    .filter(t => t >= next).sort((a, b) => a - b)[0];
  if (upcoming - next < 65 * MINUTE) defer(upcoming + 65 * MINUTE, 'reserve-regular-round');
  return { ...common, status: common.overdue ? 'overdue' : 'retry-pending', due: next <= now,
    nextRunAt: new Date(next).toISOString(),
    // 兜底原因按实际剩下的那个轴来写，历史已齐时不再误报 history-pending。
    reason: reasons.at(-1) || (!historyComplete ? 'history-pending' : 'metadata-pending'),
    // 计划只携带可执行时刻与一段样本；整份缺口清单没有读者，全量内嵌曾把状态文件撑到 2.7 MB。
    pendingRepositories: candidates.slice(0, CANDIDATE_SAMPLE), pendingRepositoryCount: candidates.length };
}

function toMinutes(t) { return Number(t.slice(0, 2)) * 60 + Number(t.slice(3)); }

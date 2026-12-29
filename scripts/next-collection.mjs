import { planRecovery, REGULAR_TIMES } from './recovery-policy.mjs';

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const BEIJING = 480 * MINUTE;
const midnight = ms => Math.floor((ms + BEIJING) / DAY) * DAY - BEIJING;

function timestamp(value) {
  const ms = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(ms) ? ms : -Infinity;
}

// 守护每天从北京时间零点起算，在下一个实际触发时刻重新核对主任务避让规则。
function watchAtOrAfter(ms, interval) {
  const start = midnight(ms);
  return start + Math.min(DAY, Math.ceil((ms - start) / interval) * interval);
}

/** 估算下次可发起采集的时刻。守护的只读巡检和保护期内的空跑不计入。 */
export function nextCollection({
  now, times = REGULAR_TIMES, intervalMinutes = 15, lastStartedAt, retryAfter,
  recoveryAt, pending = 0, recoveryEnabled = true, discoveryPlanned = false,
}) {
  if (!Number.isFinite(now) || !Array.isArray(times)) return null;
  const schedule = times.filter(time => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time));
  if (!schedule.length) return null;

  // 与 sync-scheduled.mjs 锁内的实际启动间隔一致。固定轮次错过后等下一轮。
  const last = timestamp(lastStartedAt);
  const earliest = Math.max(now + 1, last + 60 * MINUTE, timestamp(retryAfter));
  const start = midnight(earliest);
  const regular = Math.min(...schedule.map(time => {
    const [hour, minute] = time.split(':').map(Number);
    const at = start + (hour * 60 + minute) * MINUTE;
    return at < earliest ? at + DAY : at;
  }));

  if (recoveryEnabled && (pending > 0 || discoveryPlanned) && Number.isSafeInteger(intervalMinutes) && intervalMinutes > 0
      && schedule.some(time => time >= '08:00')) {
    const interval = intervalMinutes * MINUTE;
    let watch = watchAtOrAfter(Math.max(earliest, timestamp(recoveryAt)), interval);
    while (watch < regular) {
      // 复用末轮后 65 分钟、实际启动后 65 分钟、给下轮主任务留时间等限制。
      const plan = planRecovery({ pending }, {
        now: watch, lastStartedAt: Number.isFinite(last) ? new Date(last).toISOString() : null, regularTimes: schedule,
      });
      if (plan.due) return { at: new Date(watch).toISOString(), kind: discoveryPlanned ? 'discovery' : 'recovery' };
      watch = watchAtOrAfter(Date.parse(plan.nextRunAt), interval);
    }
  }
  return { at: new Date(regular).toISOString(), kind: 'regular' };
}

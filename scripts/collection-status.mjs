import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createDashboardQuota } from './dashboard-quota.mjs';
import { nextCollection } from './next-collection.mjs';
import { CORE_RESERVE } from './scheduled-policy.mjs';
import { coversLatestWindow } from '../src/data/star-activity.js';
import { metadataDayStart } from '../src/data/collection-coverage.js';

const DAY = 86400000;
const count = value => Number.isSafeInteger(value) && value >= 0;
const iso = value => Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const parse = text => { try { return JSON.parse(text.replace(/^\uFEFF/, '')); } catch { return null; } };
async function readJson(path) {
  try { return parse(await readFile(path, 'utf8')); } catch { return null; }
}

function publishedPending({ metrics, windowEnd, boards }) {
  const { tracked, historyCompleteCount, weekKnown } = metrics;
  if (!count(tracked)) return null;
  if (count(historyCompleteCount) && historyCompleteCount <= tracked) return tracked - historyCompleteCount;
  // 旧版快照中，完整的 30 日覆盖已包含最后 7 日。只有同一窗口和样本才能复用月榜覆盖。
  const month = Array.isArray(boards?.surge) && boards.surge.find(board =>
    board?.field === 'monthAdded' && board.windowEnd === windowEnd && board.coverage?.candidates === tracked);
  const eligible = month?.coverage?.eligible;
  return count(eligible) && count(weekKnown) && eligible <= weekKnown && weekKnown <= tracked ? tracked - eligible : null;
}

// 兼容没有全目录计数的旧日志。缺失时不使用重点工程进度代替。
function metadataProgress(sources, now) {
  const start = metadataDayStart(now);
  const records = sources.filter(s => s?.metadata && Date.parse(s.at) <= now)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  for (const { metadata: m, at } of records) {
    if (!count(m.total) || !count(m.totalPending) || m.totalPending > m.total ||
        Date.parse(m.cutoff) !== start || Date.parse(at) < start) continue;
    const priority = count(m.available) && m.available <= m.total && count(m.pending)
      && m.pending <= m.available && m.pending <= m.totalPending;
    return { cutoff: iso(m.cutoff), available: m.total, completed: m.total - m.totalPending, pending: m.totalPending,
      priorityRequired: priority ? m.available : null, priorityPending: priority ? m.pending : null };
  }
  return null;
}

// 每次定时任务的标准输出中，只有成功保存一批之后才有带 available/pending 的事件。
// 同时运行的只读守护也有自己的日志，按锁和实际启动时刻限定为本轮文件。
async function activeBatch(directory, started, recovery) {
  const logs = await readdir(directory).catch(() => []);
  const file = logs.filter(name => {
    const parts = /^(\d{4}-\d\d-\d\d)-(\d\d)(\d\d)(\d\d)(-watch)?\.log$/.exec(name);
    if (!parts || Boolean(parts[5]) !== recovery) return false;
    const stamp = Date.parse(`${parts[1]}T${parts[2]}:${parts[3]}:${parts[4]}+08:00`);
    return stamp <= started && started - stamp < 60000;
  }).sort().at(-1);
  if (!file) return null;
  const path = join(directory, file);
  try {
    const info = await stat(path);
    if (info.size > 2 * 1024 * 1024) return null;
    const events = (await readFile(path, 'utf8')).trim().split(/\r?\n/).map(parse);
    const batch = events.findLast(event => ['history-before', 'history-after'].includes(event?.stage)
      && count(event.available) && count(event.pending) && event.pending <= event.available);
    const core = events.find(event => event?.stage === 'core-quota' && count(event.remaining));
    return {
      metadataEvent: events.findLast(event => event?.stage === 'metadata-checkpoint' && event.metadata),
      progress: batch && { ...batch, checkedAt: iso(batch.at) || info.mtime.toISOString(), windowEnd: batch.cutoff },
      // 已有请求时，轮前余额已失效，旧版日志缺少响应头则沿用守护记录。
      quota: batch ? batch.quota : core && { ...core, observedAt: new Date(started).toISOString() },
      limit: core?.limit,
    };
  } catch { return null; }
}

export function createCollectionStatus({ root, now = Date.now, getQuota = createDashboardQuota({ now }) }) {
  const directory = join(root, '.scratch/scheduled-sync');
  const data = join(root, 'src/data');
  const read = name => readJson(join(directory, name));
  // 只在已发布快照变动时重读指标。轮询不用加载工程目录或完整历史。
  let published;
  async function publication() {
    const path = join(data, 'precomputed.json');
    const info = await stat(path).catch(() => null);
    if (!info) return null;
    if (published?.mtime === info.mtimeMs) return published;
    const snapshot = await readJson(path);
    if (!snapshot?.metrics) return null;
    published = { mtime: info.mtimeMs, generatedAt: iso(snapshot.generatedAt), windowEnd: iso(snapshot.windowEnd),
      available: snapshot.metrics.tracked, pending: publishedPending(snapshot), metadata: snapshot.metrics.metadata };
    return published;
  }
  return async function collectionStatus() {
    const [daily, last, lock, registration, snapshot] = await Promise.all([
      read('daily-state.json'), read('last-start.json'), readJson(join(data, '.sync.lock')),
      read('task-registration.json'), publication(),
    ]);
    const clock = now();
    const target = new Date(Math.floor(clock / DAY) * DAY).toISOString();
    const started = Date.parse(last?.startedAt);
    const running = started <= clock && clock - started < 55 * 60000 && Math.abs(Date.parse(lock?.acquiredAt) - started) < 60000;
    const batch = running ? await activeBatch(directory, started, last.profile === 'recovery') : null;
    const today = daily?.target === target ? daily : null;
    const valid = state => count(state?.available) && count(state.pending) && state.pending <= state.available;
    const progress = [batch?.progress, today?.required != null && today.required !== today.available ? null : today].filter(valid)
      .sort((a, b) => Date.parse(b.checkedAt) - Date.parse(a.checkedAt))[0] || snapshot;
    const available = count(progress?.available) ? progress.available : null;
    // 每天北京时间 08:00 切换目标。尚未得到新窗口时，不能沿用昨天的完成数。
    const fresh = coversLatestWindow(progress?.windowEnd, clock);
    const pending = !fresh ? available : valid(progress) ? progress.pending : null;
    const completed = count(pending) ? available - pending : null;
    const cooldown = fresh && count(progress?.cooldownPending) ? Math.min(pending, progress.cooldownPending) : null;
    const retryAfter = [daily?.retryAfter, batch?.progress?.retryAfter].map(iso).filter(value => Date.parse(value) > clock).sort().at(-1) || null;
    const cached = [batch?.quota, daily?.quota].filter(item => count(item?.remaining) && Date.parse(item.resetAt) > clock)
      .sort((a, b) => (Date.parse(b.observedAt) || 0) - (Date.parse(a.observedAt) || 0) || a.remaining - b.remaining)[0];
    const quota = await getQuota({ cached: cached ? { ...cached, limit: cached.limit ?? batch?.limit } : null, retryAfter });
    const blockedUntil = [retryAfter, quota?.remaining <= CORE_RESERVE ? quota?.resetAt : null]
      .filter(value => Date.parse(value) > clock).sort().at(-1) || null;
    const watch = registration?.Watchdog;
    const metadata = metadataProgress([batch?.metadataEvent, batch?.progress,
      { at: daily?.checkedAt, metadata: daily?.metadata },
      { at: snapshot?.generatedAt, metadata: snapshot?.metadata }], clock);
    const next = registration?.Daily && registration.State !== 'Disabled' && Array.isArray(registration.Times)
      ? nextCollection({ now: now(), times: registration.Times, intervalMinutes: watch?.IntervalMinutes,
        lastStartedAt: last?.startedAt, retryAfter: blockedUntil, recoveryAt: today?.nextRunAt,
        pending: today?.complete && !running ? 0 : (pending || metadata?.pending || today?.metadata?.pending || 0),
        discoveryPlanned: today?.discoveryPlanned,
        recoveryEnabled: Boolean(watch) && watch.State !== 'Disabled' }) : null;
    const state = running ? 'running' : pending === 0 && available ? 'complete' : blockedUntil ? 'paused'
      : !next ? 'unconfigured' : 'waiting';
    // 公开接口只返回汇总指标，不能返回任务账号、仓库缺口明细、错误原文或锁信息。
    return { schemaVersion: 1, asOf: new Date(now()).toISOString(), target, state, available, completed, pending,
      cooldown, checkedAt: iso(progress?.checkedAt || progress?.generatedAt), publishedAt: snapshot?.generatedAt || null,
      metadata, quota, next };
  };
}

import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assembleSnapshot, growthWindowEnd } from '../src/data/github-data.js';
import { emptyStarActivity, refreshStarActivity } from '../src/data/star-activity.js';
import { acquireSyncLock, releaseSyncLock, atomicWriteJson, openPrimaryStore, resolveToken, writeDataManifest } from './sync-github-data.mjs';
import { isExcludedRepository } from '../src/data/repository-exclusions.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DAY = 86400000;
// 每日增星历史覆盖全部可用工程。榜单重点集合仍优先补历史，且只有这部分需每日核验元数据。
const DAILY_ADDED_FLOOR = 100;
const NEW_COHORT_DAYS = 30;

export function historyTiers(available, now = Date.now()) {
  const fresh = project => project.createdAt && now - Date.parse(project.createdAt) <= NEW_COHORT_DAYS * DAY;
  const active = project => (project.weekAdded !== null && project.weekAdded >= DAILY_ADDED_FLOOR)
    || (project.prevWeekAdded !== null && project.prevWeekAdded >= DAILY_ADDED_FLOOR);
  const unknown = project => project.activityWindowEnd === null || project.weekAdded === null;
  const priority = available.filter(project => fresh(project) || active(project) || unknown(project));
  return { daily: available, priority };
}

export function historyCoverage(projects, activity, now = Date.now()) {
  const snapshot = assembleSnapshot(projects, { now, starActivity: activity });
  const cutoff = growthWindowEnd(snapshot);
  const staleWindow = !cutoff || now - Date.parse(cutoff) >= DAY;
  const available = snapshot.projects.filter(p => p.availability === 'available' && !isExcludedRepository(p));
  const { daily, priority } = historyTiers(available, now);
  const behind = project => staleWindow || project.activityWindowEnd !== cutoff || project.weekAdded === null || project.monthAdded === null;
  const priorityPending = priority.filter(behind);
  const prioritySet = new Set(priority);
  const tail = daily.filter(p => behind(p) && !prioritySet.has(p))
    .sort((a, b) => a.activityWindowEnd.localeCompare(b.activityWindowEnd));
  const pending = [...priorityPending, ...tail];
  const cooldownPending = pending.filter(p => Date.parse(starCooldown(snapshot.starActivity, p.fullName)) > now).length;
  const metadataCutoff = Math.floor(now / DAY) * DAY - 8 * 3600000;
  const metadataPending = priority.filter(p => Date.parse(p.fetchedAt) < metadataCutoff || !p.fetchedAt || !p.createdAt);
  return { projects: available, daily, pending, priorityPending, tail, metadataPending,
    registered: snapshot.projects, prioritySet, activity: snapshot.starActivity, report: {
    cutoff, staleWindow, available: available.length, required: daily.length, priorityRequired: priority.length, rotating: 0, pending: pending.length,
    metadata: { cutoff: new Date(metadataCutoff).toISOString(), available: priority.length,
      total: available.length, eligible: priority.length - metadataPending.length, pending: metadataPending.length },
    cooldownPending, retryablePending: pending.length - cooldownPending,
    weekEligible: snapshot.surgeBoards[0].coverage.eligible,
    monthEligible: snapshot.surgeBoards[1].coverage.eligible,
    boards: [...snapshot.surgeBoards, ...snapshot.newGrowthBoards].map(b => ({ id: b.id, ...b.coverage, windowEnd: b.windowEnd })),
  } };
}

function starCooldown(activity, name) {
  const until = [activity.status?.historyUnavailable?.[name], activity.status?.historyAttempts?.[name]?.retryAfter]
    .filter(x => Number.isFinite(Date.parse(x))).sort().at(-1);
  return until || null;
}

export async function inspectHistoryFiles() {
  const [saved, activity] = await Promise.all(['github-snapshot.json', 'star-activity.json'].map(async name => {
    try { return JSON.parse(await readFile(join(ROOT, 'src/data', name), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; return name === 'github-snapshot.json' ? { projects: [] } : emptyStarActivity(); }
  }));
  return inspectHistoryState(saved, activity);
}

export function inspectHistoryState(saved, activity, now = Date.now()) {
  const coverage = historyCoverage(saved.projects, activity, now);
  const state = coverage.report;
  // 只在内存中提供已登记工程的候补名单。无采样时间的旧候选可复核，但不计入覆盖率。
  const metadataCutoff = Date.parse(state.metadata.cutoff);
  const extraMetadataPendingRepositories = coverage.registered
    .filter(p => !coverage.prioritySet.has(p) && (p.availability === 'available' || (p.availability === 'unverified' && !p.fetchedAt)))
    .filter(p => (!p.fetchedAt || Date.parse(p.fetchedAt) < metadataCutoff) && !(Date.parse(p.nextRetryAt) > now))
    .filter(p => !(Date.parse(starCooldown(coverage.activity, p.fullName)) > now))
    .sort((a, b) => (Date.parse(a.fetchedAt) || 0) - (Date.parse(b.fetchedAt) || 0) || a.fullName.localeCompare(b.fullName))
    .map(p => p.fullName);
  const rates = [activity.status?.rateLimit, saved.rateLimits?.core]
    .filter(q => q && Number.isSafeInteger(q.remaining) && Date.parse(q.resetAt) > now)
    .sort((a, b) => a.remaining - b.remaining);
  const retryAfter = [activity.status?.retryAfter, saved.sync?.retryAfter].filter(x => Number.isFinite(Date.parse(x))).sort().at(-1) || null;
  return { ...state, quota: rates[0] || null, retryAfter, extraMetadataPendingRepositories,
    queuedCandidates: saved.discoveryQueue?.length || 0,
    // 这里必须保留完整缺口清单：补偿选仓库、冷却判定与守护去重都用它做决策，截断会削掉恢复吞吐。
    // 落盘时的抽样发生在 recovery-policy 的计划输出（CANDIDATE_SAMPLE），不要在读取侧裁剪。
    metadataPendingRepositories: coverage.metadataPending.map(p => ({ fullName: p.fullName, retryAt: p.nextRetryAt || null })),
    pendingRepositories: coverage.pending.map(p => ({ fullName: p.fullName, githubId: p.githubId,
      retryAt: starCooldown(coverage.activity, p.fullName),
      reason: coverage.activity.status?.historyAttempts?.[p.fullName]?.errorKind || 'missing-window',
      error: coverage.activity.status?.historyAttempts?.[p.fullName]?.error || null,
      verifyMetadata: Date.parse(coverage.activity.status?.historyUnavailable?.[p.fullName]) > now,
    })) };
}

// 每轮只尝试同一工程一次；新日界后即使缓存未过 TTL，也必须补当期窗口。
export async function fillStarHistory(projects, activity = emptyStarActivity(), {
  token = '', maxRequests = 4600, batchSize = 500, maxRuntimeMs = 45 * 60000, quotaReserve,
  now = () => Date.now(), fetchImpl = fetch, save = async () => {}, onProgress = () => {},
} = {}) {
  const started = now();
  let state = historyCoverage(projects, activity, now());
  const before = state.report;
  activity = state.activity;
  const attempted = new Set();
  let requests = 0, updated = 0, failures = 0, failuresWithoutUpdate = 0, reason = 'complete';
  while (state.pending.length) {
    if (now() - started >= maxRuntimeMs) { reason = 'time-budget'; break; }
    if (requests >= maxRequests) { reason = 'request-budget'; break; }
    if (Date.parse(activity.status?.retryAfter) > now() && (!token || activity.status?.authenticated)) { reason = 'rate-limit'; break; }
    const batchNow = now();
    const selectable = p => !attempted.has(p.fullName) && !(Date.parse(starCooldown(activity, p.fullName)) > batchNow);
    let candidates = state.priorityPending.filter(selectable);
    if (!candidates.length) {
      // refreshStarActivity 会在批内按新旧工程调度，单独传入最早的可补日界，避免新缺口挤掉积压项。
      const oldest = state.tail.find(selectable);
      if (oldest) candidates = state.tail.filter(p => p.activityWindowEnd === oldest.activityWindowEnd && selectable(p));
    }
    if (!candidates.length) { reason = 'cooldown-or-upstream-delay'; break; }
    const previous = activity;
    const next = await refreshStarActivity(candidates, activity, {
      token, now, fetchImpl, quotaReserve, ttlMs: 0,
      // 日界由接口周时间戳锚定，不能假定 UTC 零点：以当日已有记录的日界作为下界，
      // 并要求覆盖最新完整统计日，锚点不在零点的合法响应不再被永久判成 upstream-delay。
      requiredWindowEnd: state.report.cutoff, requireLatestWindow: true,
      limit: Math.min(batchSize, maxRequests - requests),
      maxRuntimeMs: Math.min(5 * 60000, maxRuntimeMs - (now() - started)),
    });
    // 每次真实请求（含 404、限额与异常）都会新建 attempt；未发请求时缓存的上批统计不能累加。
    const touched = candidates.filter(p => next.status.historyAttempts[p.fullName]
      && next.status.historyAttempts[p.fullName] !== previous.status?.historyAttempts?.[p.fullName]);
    const count = touched.length;
    for (const p of touched) attempted.add(p.fullName);
    activity = next;
    requests += count;
    if (count) {
      updated += next.status.updated;
      failures += next.status.failures;
    }
    // 各批次持久化；限额、失败与不完整历史也保留已成功数据及冷却状态。
    await save(activity);
    state = historyCoverage(projects, activity, now());
    await onProgress({ requests, updated, failures, ...state.report, at: new Date(now()).toISOString(),
      quota: activity.status?.rateLimit || null, retryAfter: activity.status?.retryAfter || null });
    if (Date.parse(next.status?.retryAfter) > now()) { reason = 'rate-limit'; break; }
    if (!count) { reason = 'cooldown-or-upstream-delay'; break; }
    // 最旧日界可能只有一个仓库。单项失败继续补其他日界，连续失败仍按请求层的三次上限停止。
    failuresWithoutUpdate = next.status.updated ? 0 : failuresWithoutUpdate + next.status.failures;
    if (next.status.failures && (failuresWithoutUpdate >= 3 || (!next.status.updated && !state.pending.some(selectable)))) {
      reason = touched.every(p => next.status.historyAttempts?.[p.fullName]?.errorKind === 'upstream-delay') ? 'upstream-delay' : 'upstream-error';
      break;
    }
  }
  await save(activity);
  return { activity, requests, updated, failures, reason, before, after: state.report };
}

// 调用者负责持锁，便于整个“补历史—采元数据—补新候选”共用一个锁。
export async function fillHistoryFiles(options = {}) {
  let saved = { projects: [] };
  try { saved = JSON.parse(await readFile(join(ROOT, 'src/data/github-snapshot.json'), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!Array.isArray(saved.projects)) throw new Error('仓库快照结构无效');
  let activity = emptyStarActivity();
  try { activity = JSON.parse(await readFile(join(ROOT, 'src/data/star-activity.json'), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  // 启用 SQLite 主存储时，补齐过程的每批官方历史也写进数据库，避免随后同一轮
  // 采集从数据库读到旧的历史并覆盖掉刚补齐的 JSON 进度。
  const primary = await openPrimaryStore({ root: ROOT });
  try {
    return await fillStarHistory(saved.projects, activity, { token: resolveToken(), ...options,
      save: async cache => {
        await atomicWriteJson(join(ROOT, 'src/data/star-activity.json'), cache);
        primary?.saveActivity(cache);
      },
    });
  } finally {
    primary?.close();
    // 补历史也会改写 star-activity.json；同步刷新数据清单，避免发布/恢复时
    // 把刚补齐的有效进度判成清单不一致。
    await writeDataManifest({ root: ROOT });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const lock = join(ROOT, 'src/data/.sync.lock');
  if (!acquireSyncLock(lock)) console.log('已有采集器运行，本次历史补齐跳过。');
  else {
    try {
      const result = await fillHistoryFiles({ onProgress: progress => console.log(JSON.stringify(progress)) });
      console.log(JSON.stringify({ ...result, activity: undefined }));
      if (result.reason === 'upstream-error') process.exitCode = 1;
    } catch (error) { console.error(error.message); process.exitCode = 1; }
    finally { releaseSyncLock(lock); }
  }
}

import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assembleSnapshot, growthWindowEnd } from '../src/data/github-data.js';
import { emptyStarActivity, refreshStarActivity } from '../src/data/star-activity.js';
import { acquireSyncLock, releaseSyncLock, atomicWriteJson, openPrimaryStore, resolveToken, writeDataManifest } from './sync-github-data.mjs';
import { isExcludedRepository } from '../src/data/repository-exclusions.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DAY = 86400000;
// 每日必需集合：只有能进榜的工程才要求当天补齐当期窗口，其余长尾按 3 天分区轮转。
// 依据实测：飙升榜第 30 名周增约 3,700，阈值 100 已远超榜单需要；新建榜只涉及近 30 天工程。
// 历史未知（weekAdded 为 null）的工程必须留在每日集合，否则冷启动与过期记录永远补不上。
const DAILY_ADDED_FLOOR = 100;
const NEW_COHORT_DAYS = 30;
const ROTATE_DAYS = 3;

// 稳定分区：同一工程每 ROTATE_DAYS 天轮到一次，且每天的长尾工作量是可预测的 1/3。
export function rotationSlot(fullName, dayIndex) {
  let hash = 2166136261;
  for (let index = 0; index < fullName.length; index += 1) {
    hash ^= fullName.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % ROTATE_DAYS === ((dayIndex % ROTATE_DAYS) + ROTATE_DAYS) % ROTATE_DAYS;
}

export function historyTiers(available, now = Date.now()) {
  const dayIndex = Math.floor(now / DAY);
  const fresh = project => project.createdAt && now - Date.parse(project.createdAt) <= NEW_COHORT_DAYS * DAY;
  const active = project => (project.weekAdded !== null && project.weekAdded >= DAILY_ADDED_FLOOR)
    || (project.prevWeekAdded !== null && project.prevWeekAdded >= DAILY_ADDED_FLOOR);
  const unknown = project => project.activityWindowEnd === null || project.weekAdded === null;
  const daily = available.filter(project => fresh(project) || active(project) || unknown(project));
  const inDaily = new Set(daily.map(project => project.fullName));
  const rotating = available.filter(project => !inDaily.has(project.fullName) && rotationSlot(project.fullName, dayIndex));
  return { daily, rotating };
}

export function historyCoverage(projects, activity, now = Date.now()) {
  const snapshot = assembleSnapshot(projects, { now, starActivity: activity });
  const cutoff = growthWindowEnd(snapshot);
  const staleWindow = !cutoff || now - Date.parse(cutoff) >= DAY;
  const available = snapshot.projects.filter(p => p.availability === 'available' && !isExcludedRepository(p));
  const { daily, rotating } = historyTiers(available, now);
  const behind = project => staleWindow || project.activityWindowEnd !== cutoff || project.weekAdded === null || project.monthAdded === null;
  const pending = daily.filter(behind);
  const rotatingDue = rotating.filter(behind);
  const cooldownPending = pending.filter(p => Date.parse(starCooldown(snapshot.starActivity, p.fullName)) > now).length;
  return { projects: available, daily, pending, rotating: rotatingDue, activity: snapshot.starActivity, report: {
    cutoff, staleWindow, available: available.length, required: daily.length, rotating: rotatingDue.length, pending: pending.length,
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
  const coverage = historyCoverage(saved.projects, activity);
  const state = coverage.report;
  const metadataCutoff = Math.floor(Date.now() / DAY) * DAY - 8 * 3600000;
  // 元数据验收同样只覆盖每日必需集合：长尾随 3 天轮转变新，不参与当日验收判定。
  const metadataPending = coverage.daily.filter(p => Date.parse(p.fetchedAt) < metadataCutoff || !p.fetchedAt || !p.createdAt);
  const rates = [activity.status?.rateLimit, saved.rateLimits?.core]
    .filter(q => q && Number.isSafeInteger(q.remaining) && Date.parse(q.resetAt) > Date.now())
    .sort((a, b) => a.remaining - b.remaining);
  const retryAfter = [activity.status?.retryAfter, saved.sync?.retryAfter].filter(x => Number.isFinite(Date.parse(x))).sort().at(-1) || null;
  return { ...state, quota: rates[0] || null, retryAfter,
    queuedCandidates: saved.discoveryQueue?.length || 0,
    metadata: { cutoff: new Date(metadataCutoff).toISOString(), available: coverage.daily.length,
      total: coverage.projects.length, eligible: coverage.daily.length - metadataPending.length, pending: metadataPending.length },
    // 这里必须保留完整缺口清单：补偿选仓库、冷却判定与守护去重都用它做决策，截断会削掉恢复吞吐。
    // 落盘时的抽样发生在 recovery-policy 的计划输出（CANDIDATE_SAMPLE），不要在读取侧裁剪。
    metadataPendingRepositories: metadataPending.map(p => ({ fullName: p.fullName, retryAt: p.nextRetryAt || null })),
    pendingRepositories: coverage.pending.map(p => ({ fullName: p.fullName, githubId: p.githubId,
      retryAt: starCooldown(coverage.activity, p.fullName),
      reason: coverage.activity.status?.historyAttempts?.[p.fullName]?.errorKind || 'missing-window',
      error: coverage.activity.status?.historyAttempts?.[p.fullName]?.error || null,
      verifyMetadata: Date.parse(coverage.activity.status?.historyUnavailable?.[p.fullName]) > Date.now(),
    })) };
}

// 每轮只尝试同一工程一次；新日界后即使缓存未过 TTL，也必须补当期窗口。
export async function fillStarHistory(projects, activity = emptyStarActivity(), {
  token = '', maxRequests = 4600, batchSize = 500, maxRuntimeMs = 45 * 60000,
  now = () => Date.now(), fetchImpl = fetch, save = async () => {}, onProgress = () => {},
} = {}) {
  const started = now();
  let state = historyCoverage(projects, activity, now());
  const before = state.report;
  activity = state.activity;
  const attempted = new Set();
  let requests = 0, updated = 0, failures = 0, reason = 'complete';
  // 先消化每日必需集合，再拿剩余预算轮转长尾；长尾落后不阻塞当日验收。
  while (state.pending.length || state.rotating.length) {
    if (now() - started >= maxRuntimeMs) { reason = 'time-budget'; break; }
    if (requests >= maxRequests) { reason = 'request-budget'; break; }
    if (Date.parse(activity.status?.retryAfter) > now() && (!token || activity.status?.authenticated)) { reason = 'rate-limit'; break; }
    const selectable = list => list.filter(p => !attempted.has(p.fullName))
      .filter(p => !(Date.parse(activity.status?.historyUnavailable?.[p.fullName]) > now()))
      .filter(p => !(Date.parse(activity.status?.historyAttempts?.[p.fullName]?.retryAfter) > now()));
    let candidates = selectable(state.pending);
    if (!candidates.length) candidates = selectable(state.rotating);
    if (!candidates.length) { reason = 'cooldown-or-upstream-delay'; break; }
    const previous = activity;
    const next = await refreshStarActivity(candidates, activity, {
      token, now, fetchImpl, ttlMs: 0,
      // 日界由接口周时间戳锚定，不能假定 UTC 零点：以当日已有记录的日界作为下界，
      // 并要求覆盖最新完整统计日，锚点不在零点的合法响应不再被永久判成 upstream-delay。
      requiredWindowEnd: state.report.cutoff, requireLatestWindow: true,
      limit: Math.min(batchSize, maxRequests - requests),
      maxRuntimeMs: Math.min(5 * 60000, maxRuntimeMs - (now() - started)),
    });
    const touched = candidates.filter(p => next.status?.historyAttempts?.[p.fullName] !== previous.status?.historyAttempts?.[p.fullName]
      || next.repositories[p.fullName] !== previous.repositories[p.fullName]);
    const count = touched.length;
    const changed = count > 0;
    for (const p of candidates) {
      if (next.status?.historyAttempts?.[p.fullName] !== previous.status?.historyAttempts?.[p.fullName]
        || next.repositories[p.fullName] !== previous.repositories[p.fullName]) attempted.add(p.fullName);
    }
    activity = next;
    requests += count;
    updated += changed ? next.status.updated || 0 : 0;
    failures += changed ? next.status.failures || 0 : 0;
    // 各批次持久化；限额、失败与不完整历史也保留已成功数据及冷却状态。
    await save(activity);
    state = historyCoverage(projects, activity, now());
    await onProgress({ requests, updated, failures, ...state.report });
    if (Date.parse(next.status?.retryAfter) > now()) { reason = 'rate-limit'; break; }
    if (!count) { reason = 'cooldown-or-upstream-delay'; break; }
    if (changed && next.status.failures && !next.status.updated) {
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

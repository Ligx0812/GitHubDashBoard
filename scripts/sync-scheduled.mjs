import { appendFile, mkdir, readFile, rename, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fillHistoryFiles, inspectHistoryFiles } from './fill-star-history.mjs';
import { planCapacity, coverageCompletion, CORE_RESERVE, ROUND_BUDGET } from './scheduled-policy.mjs';
import { daytimeDiscoveryAt, metadataPending, planRecovery, REGULAR_TIMES } from './recovery-policy.mjs';
import { acquireSyncLock, releaseSyncLock, runSync, parseArguments, atomicWriteJson, resolveToken } from './sync-github-data.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// 覆盖日志按行追加且无人回读历史行；超过阈值滚动成一代备份，避免无限增长（曾累积到 532 MB）。
const COVERAGE_ROTATE_BYTES = 4 * 1024 * 1024;

export async function rotateCoverageLog(path, limit = COVERAGE_ROTATE_BYTES, backupPath = `${path}.prev`) {
  try {
    if ((await stat(path)).size <= limit) return false;
    await rename(path, backupPath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

// 仅在确认需要运行的批次查询。其他客户端也可能消耗同一账户的额度。
export async function readCoreQuota({ token = resolveToken(), fetchImpl = fetch } = {}) {
  if (!token) throw new Error('缺少定时采集凭据');
  const response = await fetchImpl('https://api.github.com/rate_limit', {
    headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15000), redirect: 'error',
  });
  if (!response.ok) throw new Error('无法确认 GitHub 请求额度');
  const core = (await response.json()).resources?.core;
  if (!Number.isSafeInteger(core?.remaining) || core.remaining < 0 || !Number.isSafeInteger(core.reset)
      || !Number.isSafeInteger(core.limit) || core.remaining > core.limit) throw new Error('GitHub 额度信息无效');
  return { remaining: core.remaining, resetAt: new Date(core.reset * 1000).toISOString(), limit: core.limit };
}

export async function runScheduledSync({ profile = 'hot', budget = ROUND_BUDGET, translateLimit = 250, harvest = false,
  maxRuntimeMs = 50 * 60000, now = () => Date.now(), fill = fillHistoryFiles, collect = runSync, report = console.log,
  inspect = inspectHistoryFiles, historyTimes, maxNewPerRound = 250, recoveryState = null, lastStartedAt = null, regularTimes = REGULAR_TIMES,
  readQuota = null,
} = {}) {
  if (!['full', 'hot', 'recovery'].includes(profile) || !Number.isSafeInteger(budget) || budget <= 0) throw new Error('自动同步配置无效');
  budget = Math.min(budget, ROUND_BUDGET);
  const deadlineAt = now() + maxRuntimeMs;
  const initialState = { ...await inspect() };
  if (readQuota && !(Date.parse(initialState.retryAfter) > now())) {
    try {
      const live = await readQuota();
      if (!(Date.parse(live.resetAt) > now()) || !Number.isSafeInteger(live.remaining)) throw new Error('额度已过期');
      if (!(Date.parse(initialState.quota?.resetAt) > now()) || live.remaining < initialState.quota.remaining) initialState.quota = live;
      report(JSON.stringify({ stage: 'core-quota', ...initialState.quota, reserve: CORE_RESERVE }));
    } catch {
      // 未确认配额时本轮不采，不能将一次网络错误当成满额。
      initialState.quota = { remaining: 0, resetAt: new Date(now() + 60000).toISOString() };
      report(JSON.stringify({ stage: 'core-quota', status: 'unavailable' }));
    }
  }
  const capacity = planCapacity(initialState, { budget, now: now(), historyTimes, maxNewPerRound });
  report(JSON.stringify({ stage: 'capacity-preflight', ...capacity }));
  let remaining = capacity.effectiveBudget, exitCode = 0;
  // 阶段间共享同一个退避时刻：任一阶段撞上全局限额后，后续阶段不应再向任何端点发请求。
  let blockedUntil = Date.parse(initialState.retryAfter) || NaN;
  let rateLimited = blockedUntil > now();
  const phases = [];
  const metadataDeadline = count => deadlineAt - Math.min(Math.max(0, (deadlineAt - now()) / 3), Math.max(120000, count * 1000));
  const noteBackoff = at => { const ms = Date.parse(at); if (Number.isFinite(ms) && ms > now()) { blockedUntil = ms; rateLimited = true; } };
  // 有历史积压时，限制元数据的预留量。全部可重试历史采齐后才扩大元数据批次。
  const metadataCap = profile === 'full' ? Infinity : 450;
  // 当日验收缺口的定向名单：冷却中的不选，否则会白占本轮名额。
  const retryableMetadataTargets = state => {
    const nowMs = now();
    const verify = (state.pendingRepositories || []).filter(item => item.verifyMetadata).map(item => item.fullName);
    const priority = (state.metadataPendingRepositories || [])
      .filter(item => !(Date.parse(item.retryAt) > nowMs)).map(item => item.fullName);
    return [...new Set([...verify, ...priority])];
  };
  // 只有不可访问的仓库且没有采样成功时，底层采集器也会返回 1。成功核实下架属于有效进度。
  const metadataExitCode = result => result.unavailable > 0 && !result.failures && !(Date.parse(result.retryAfter) > now())
    ? 0 : result.exitCode || 0;
  const backfill = async (stage, { reserve = 0 } = {}) => {
    if (remaining <= 0 || now() >= deadlineAt) return;
    if (blockedUntil > now()) {
      // 前序阶段已进入全局退避：本轮不再发请求，只记录并交给后续轮次。
      rateLimited = true;
      const skipped = { stage, requests: 0, updated: 0, reason: 'rate-limit', blockedUntil: new Date(blockedUntil).toISOString() };
      phases.push(skipped); report(JSON.stringify(skipped));
      return skipped;
    }
    // 只从覆盖历史后预计剩余的请求中预留元数据预算。
    const allowance = Math.max(0, remaining - reserve);
    if (allowance <= 0) {
      const skipped = { stage, requests: 0, updated: 0, reason: 'budget-reserved' };
      phases.push(skipped); report(JSON.stringify(skipped));
      return skipped;
    }
    const result = await fill({ maxRequests: allowance, batchSize: 500, quotaReserve: CORE_RESERVE, maxRuntimeMs: deadlineAt - now(),
      onProgress: progress => report(JSON.stringify({ stage, ...progress })),
    });
    if (result.requests > allowance) throw new Error('历史补齐超出共享预算');
    remaining -= result.requests;
    if (result.reason === 'upstream-error') exitCode = 1;
    if (result.reason === 'rate-limit') noteBackoff(result.activity?.status?.retryAfter || new Date(now() + 60000).toISOString());
    phases.push({ stage, requests: result.requests, updated: result.updated, reason: result.reason, before: result.before, after: result.after });
    report(JSON.stringify(phases.at(-1)));
    return result;
  };
  let initial;
  if (profile === 'recovery') {
    // 先复核历史异常及重点工程，再用剩余预算核验当日尚未更新的普通工程。
    const priorityMetadataNames = retryableMetadataTargets(initialState);
    const names = [...new Set([...priorityMetadataNames, ...(initialState.extraMetadataPendingRepositories || [])])];
    const metadataBudget = Math.max(0, remaining - capacity.retryablePending);
    if (names.length && metadataBudget > 0 && now() < deadlineAt && !(blockedUntil > now())) {
      const collectDeadline = initialState.pending > 0 ? metadataDeadline(initialState.pending) : deadlineAt;
      const result = await collect({ ...parseArguments([]), discover: false, harvest: false,
        managedHistory: true, checkpoint: true, metadataNames: names, priorityMetadataNames, maxNewRepositories: 0, coreReserve: CORE_RESERVE,
        maxRuntimeMs: Math.max(0, collectDeadline - now()),
        limit: Math.min(3000, metadataBudget, names.length), budget: metadataBudget, translate: false, translateLimit: 0, deadlineAt: collectDeadline });
      if (result.requests > metadataBudget) throw new Error('补偿元数据超出共享预算');
      remaining -= result.requests;
      noteBackoff(result.retryAfter);
      exitCode = metadataExitCode(result);
      phases.push({ stage: 'metadata', ...result });
      report(JSON.stringify(phases.at(-1)));
    }
    initial = await backfill('history-after');
  } else {
    // 先覆盖所有可重试的历史缺口，有余量才为本轮元数据保留请求。
    const reserve = Math.min(retryableMetadataTargets(initialState).length, metadataCap,
      Math.max(0, remaining - Math.max(1, capacity.retryablePending)));
    initial = await backfill('history-before', { reserve });
  }
  // 仅全局限额阻断后续阶段；个别历史失败保留缺口，但不能阻塞元数据与候选发现。
  if (profile !== 'recovery' && initial?.reason !== 'rate-limit' && !(blockedUntil > now()) && remaining > 0 && now() < deadlineAt) {
    const admissionState = await inspect();
    const admission = planCapacity(admissionState, { budget, now: now(), historyTimes, maxNewPerRound, roundRemaining: remaining });
    const canDiscover = profile === 'full' && admission.discoveryLimit > 0;
    const reservedRequests = Math.min(Math.max(0, remaining - 1), admission.retryablePending + (canDiscover ? admission.discoveryLimit : 0));
    const collectDeadline = canDiscover || initialState.pending > 0 ? metadataDeadline(canDiscover ? admission.discoveryLimit : initialState.pending) : deadlineAt;
    // 增星历史补齐后，剩余窗口可用于尚未刷新的元数据。热榜阶段不重复刷新已采样工程。
    const targeted = Array.isArray(admissionState.extraMetadataPendingRepositories);
    const expand = targeted && !admission.retryablePending;
    const priorityTargets = retryableMetadataTargets(admissionState);
    // 两组共用同一次采集的额度、截止时间和限流状态；采集器排序时也要保留重点优先级。
    const metadataTargets = expand ? [...new Set([...priorityTargets, ...admissionState.extraMetadataPendingRepositories])] : priorityTargets;
    const options = { ...parseArguments([]), limit: profile === 'full' || expand ? 3000 : 300,
      discover: canDiscover, discoveryPages: 2, maxNewRepositories: canDiscover ? admission.discoveryLimit : 0,
      discoveryPriority: admission.recentDiscoveryNeeded ? 'recent' : null,
      metadataNames: targeted || metadataTargets.length ? metadataTargets : null,
      priorityMetadataNames: expand ? priorityTargets : [],
      budget: Math.min(remaining - reservedRequests, expand && profile === 'hot' ? 3000 : metadataCap), coreReserve: CORE_RESERVE,
      translateLimit: profile === 'full' ? translateLimit : 0, harvest: canDiscover && harvest,
      deadlineAt: collectDeadline, managedHistory: true, checkpoint: true,
    };
    report(JSON.stringify({ stage: 'discovery-policy', enabled: canDiscover, maxNewRepositories: options.maxNewRepositories, reason: admission.discoveryReason }));
    const result = targeted && !metadataTargets.length && !canDiscover
      ? { requests: 0, result: 'no-pending-metadata', exitCode: 0 } : await collect(options);
    if (result.requests > options.budget) throw new Error('元数据采集超出共享预算');
    remaining -= result.requests;
    exitCode = Math.max(exitCode, metadataExitCode(result));
    // 元数据阶段的全局退避同样传导给后续历史阶段，不能让历史继续撞同一堵墙。
    noteBackoff(result.retryAfter);
    phases.push({ stage: 'metadata', ...result });
    report(JSON.stringify(phases.at(-1)));
    await backfill('history-after');
  }
  let finalState = await inspect();
  // 当日已有工程优先。仅在有余量且能为新增工程补历史时做一次公开搜索。
  const discoveryAt = daytimeDiscoveryAt(finalState, now());
  if (profile !== 'full' && !rateLimited && !exitCode && discoveryAt !== null && discoveryAt <= now()
      && maxNewPerRound > 0 && remaining >= 2 && deadlineAt - now() >= 120000) {
    const limit = Math.min(50, maxNewPerRound, remaining - 1);
    const found = await collect({ ...parseArguments([]), discover: true, discoveryPages: 1, discoveryPriority: 'today',
      harvest: false, managedHistory: true, metadataNames: [], translate: false, translateLimit: 0,
      limit: 0, maxNewRepositories: limit, budget: 1, coreReserve: CORE_RESERVE, deadlineAt: deadlineAt - 60000 });
    if (found.requests > 1) throw new Error('日间发现超出搜索预算');
    remaining -= found.requests;
    noteBackoff(found.retryAfter);
    exitCode = found.exitCode || 0;
    phases.push({ stage: 'daytime-discovery', ...found });
    report(JSON.stringify(phases.at(-1)));
    if (!rateLimited && found.admitted > 0) await backfill('history-after');
    finalState = await inspect();
  }
  const completion = coverageCompletion(finalState, now());
  const capacityAfter = planCapacity(finalState, { budget, now: now(), historyTimes, maxNewPerRound,
    roundRemaining: rateLimited ? 0 : remaining });
  const finalRound = capacity.finalHistoryRound;
  const recovery = planRecovery(finalState, { now: now(), previous: recoveryState,
    lastStartedAt: lastStartedAt || new Date(now()).toISOString(), attempted: profile === 'recovery', before: initialState, regularTimes });
  // 受限轮次是"等待"而不是"失败"：退出码只在执行错误时非零，避免把限额当成故障去补偿。
  // complete 只看实际的覆盖观测（recovery.complete），不再由容量预检这个"预测"来否决：
  // 双轴口径下预检长期为 insufficient，若让它参与判定，complete 将永远不可达。
  const blocked = capacity.effectiveBudget === 0 || rateLimited;
  const status = blocked ? 'blocked' : exitCode ? 'failed'
    : recovery.complete && !completion.queuedCandidates ? 'complete' : 'partial';
  if (rateLimited) exitCode = finalRound ? 2 : 0;
  else if (finalRound && !recovery.complete && !exitCode) exitCode = 2;
  const summary = { profile, budget, effectiveBudget: capacity.effectiveBudget,
    requests: capacity.effectiveBudget - remaining,
    remaining: budget - (capacity.effectiveBudget - remaining), usableRemaining: remaining,
    exitCode, status, rateLimited, blockedUntil: Number.isFinite(blockedUntil) ? new Date(blockedUntil).toISOString() : null,
    coverageComplete: recovery.historyComplete, finalHistoryRound: finalRound, capacity, capacityAfter, completion, phases,
    recovery };
  recovery.lastRun = { at: new Date(now()).toISOString(), profile, exitCode, status, requests: summary.requests,
    reasons: phases.map(p => ({ stage: p.stage, reason: p.reason || p.result || null })) };
  report(JSON.stringify({ stage: 'complete', ...summary }));
  return summary;
}

export async function saveDailyState(directory, state, previous = null) {
  await mkdir(join(directory, 'daily-state'), { recursive: true });
  const path = row => join(directory, 'daily-state', row.target.slice(0, 10) + '.json');
  // 午夜先切换基础信息，08:00 再切换增星。凌晨的实时进度不能覆盖昨天已封存的基础信息。
  const rolled = row => Date.parse(row.metadata?.cutoff) > Date.parse(row.target);
  if (previous?.target && previous.target !== state.target) {
    const saved = rolled(previous) ? await readJsonFile(path(previous)) : null;
    const old = saved && !rolled(saved) ? { ...previous, metadata: saved.metadata, metadataComplete: saved.metadataComplete,
      complete: previous.historyComplete && saved.metadataComplete, remainingWork: previous.pending + metadataPending(saved) } : previous;
    atomicWriteJson(path(old), { ...old, closedAt: state.checkedAt, nextRunAt: null, due: false, discoveryPlanned: false,
      status: old.complete ? 'complete' : 'missed', reason: old.complete ? 'current-window-complete' : 'window-rolled-over-incomplete' });
  }
  if (!rolled(state)) atomicWriteJson(path(state), state);
  atomicWriteJson(join(directory, 'daily-state.json'), state);
}

async function readJsonFile(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

// 只读守护：先无锁判断是否需要采集，不需要时只写诊断状态并立即结束。
// 以前先占住采集锁再判断，与主轮同分钟触发时（02:15、10:15）会让主轮整轮丢掉。
async function watchIsDue(directory, options) {
  const state = await inspectHistoryFiles();
  const daily = await readJsonFile(join(directory, 'daily-state.json'));
  const last = await readJsonFile(join(directory, 'last-start.json'));
  const recovery = planRecovery(state, { previous: daily, lastStartedAt: last?.startedAt, regularTimes: options.regularTimes });
  if (recovery.due) return true;
  const latest = await readJsonFile(join(directory, 'daily-state.json'));
  // 无锁写入前确认没有更新的一轮刚写过，避免把刚完成的状态回退成旧计划。
  if (!latest?.checkedAt || Date.parse(latest.checkedAt) <= Date.parse(recovery.checkedAt)) {
    await saveDailyState(directory, recovery, latest || daily);
  }
  const event = { at: new Date().toISOString(), stage: 'coverage-watch', target: recovery.target, status: recovery.status,
    historyPending: recovery.pending, metadataPending: metadataPending(recovery),
    attemptCount: recovery.attemptCount, nextRunAt: recovery.nextRunAt, reason: recovery.reason };
  await appendFile(join(directory, 'watchdog.jsonl'), JSON.stringify(event) + '\n');
  console.log(JSON.stringify(event));
  process.exitCode = 0;
  return false;
}

async function main() {
  const lock = join(ROOT, 'src/data/.sync.lock');
  try {
    const args = process.argv.slice(2);
    const options = {};
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--profile') options.profile = args[++i];
      else if (args[i] === '--budget') options.budget = Number(args[++i]);
      else if (args[i] === '--translate-limit') options.translateLimit = Number(args[++i]);
      else if (args[i] === '--history-times') options.historyTimes = args[++i].split(',');
      else if (args[i] === '--regular-times') options.regularTimes = args[++i].split(',');
      else if (args[i] === '--watch') { options.watch = true; options.profile = 'recovery'; }
      else if (args[i] === '--max-new-per-round') options.maxNewPerRound = Number(args[++i]);
      else if (args[i] === '--max-runtime-minutes') {
        const minutes = Number(args[++i]);
        if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 50) throw new Error('运行时长必须为1至50分钟');
        options.maxRuntimeMs = minutes * 60000;
      }
      else if (args[i] === '--harvest') options.harvest = true;
      else throw new Error('无法识别自动同步参数：' + args[i]);
    }
    if (options.translateLimit !== undefined && (!Number.isSafeInteger(options.translateLimit) || options.translateLimit < 0)) throw new Error('翻译上限无效');
    const directory = join(ROOT, '.scratch/scheduled-sync');
    await mkdir(directory, { recursive: true });
    if (options.watch && !(await watchIsDue(directory, options))) return;
    if (!acquireSyncLock(lock)) console.log('已有采集器运行，本次自动同步跳过。');
    else {
      try {
        const startPath = join(directory, 'last-start.json');
        const last = await readJsonFile(startPath);
        const startedAt = new Date().toISOString();
        const daily = await readJsonFile(join(directory, 'daily-state.json'));
        const previous = last ? Date.parse(last.startedAt) : null;
        if (last && !Number.isFinite(previous)) throw new Error('上轮启动记录无效，无法确认小时请求间隔');
        // 计划间隔65分钟，实际保护60分钟；余下5分钟容纳进程启动抖动。
        const nextAllowed = last ? previous + 60 * 60000 : 0;
        let result;
        if (nextAllowed > Date.parse(startedAt)) {
          const budget = Math.min(options.budget ?? ROUND_BUDGET, ROUND_BUDGET);
          result = { profile: options.profile ?? 'hot', budget, requests: 0, remaining: budget, exitCode: 0,
            phases: [], status: 'skipped', coverageComplete: null, skipped: 'minimum-interval', nextAllowedAt: new Date(nextAllowed).toISOString() };
          console.log(JSON.stringify({ stage: 'complete', ...result }));
        } else {
          // 在整轮采集锁内记录实际启动，避免补触发或手动启动挤进同一小时。
          atomicWriteJson(startPath, { startedAt, profile: options.profile ?? 'hot' });
          result = await runScheduledSync({ ...options, readQuota: readCoreQuota, recoveryState: daily, lastStartedAt: startedAt, report: line => {
            console.log(line);
            const event = JSON.parse(line);
            if (event.stage === 'capacity-preflight') atomicWriteJson(join(directory, 'capacity-preflight.json'), { at: new Date().toISOString(), ...event });
          } });
        }
        const coveragePath = join(directory, 'coverage.jsonl');
        await rotateCoverageLog(coveragePath);
        const record = { at: new Date().toISOString(), ...result };
        await appendFile(coveragePath, JSON.stringify(record) + '\n');
        if (result.completion) atomicWriteJson(join(directory, 'latest-status.json'), record);
        if (result.recovery) await saveDailyState(directory, result.recovery, daily);
        process.exitCode = result.exitCode;
      } finally { releaseSyncLock(lock); }
    }
  } catch (error) {
    console.error(error.message); process.exitCode = 1;
    const directory = join(ROOT, '.scratch/scheduled-sync');
    await mkdir(directory, { recursive: true });
    atomicWriteJson(join(directory, 'watchdog-error.json'), { at: new Date().toISOString(), message: error.message });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  CATEGORY_META, README_CATEGORY_VERSION, currentReadmeCategory, fetchPublicReadme,
  metadataClassification, withinScope,
} from '../src/data/github-data.js';
import { isExcludedRepository } from '../src/data/repository-exclusions.js';
import { quotaFromHeader } from '../src/data/star-activity.js';
import {
  acquireSyncLock, releaseSyncLock, atomicWriteJson, openPrimaryStore, verifyStoreIfEnabled, writeDataManifest,
} from './sync-github-data.mjs';
import { classifyReadme } from './classify-readme.mjs';
import { createCategoryRecorder } from './category-runs.mjs';
import { cacheCategoryDocument } from './category-documents.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOUR = 3600_000;
const categories = new Set(CATEGORY_META.map(item => item.id));
const iso = ms => new Date(ms).toISOString();
const ANONYMOUS_RESERVE = 5;

// The collector's token may also grant private access. Both the optional
// preferred-document lookup and its quota check use the anonymous bucket.
async function anonymousQuota(fetchImpl) {
  const response = await fetchImpl('https://api.github.com/rate_limit', {
    headers: { Accept: 'application/vnd.github+json' }, credentials: 'omit',
    signal: AbortSignal.timeout(6000), redirect: 'error',
  });
  if (!response.ok) return null;
  const core = (await response.json()).resources?.core;
  if (!Number.isSafeInteger(core?.remaining) || !Number.isSafeInteger(core.limit)
      || core.remaining < 0 || core.remaining > core.limit || !Number.isSafeInteger(core.reset)) return null;
  return { remaining: core.remaining, resetAt: core.reset * 1000 };
}

export function createReadmeReader({ fetchImpl = fetch, now = Date.now } = {}) {
  let quota;
  return async fullName => {
    let failure;
    try {
      const markdown = await fetchPublicReadme(fullName, { rawOnly: true, fetchImpl });
      if (markdown.trim()) return markdown;
    } catch (error) {
      if (error.deferred) throw error;
      failure = error;
    }
    if (quota === undefined) quota = await anonymousQuota(fetchImpl).catch(() => null);
    if (!quota || quota.remaining <= ANONYMOUS_RESERVE || quota.resetAt <= now()) {
      if (failure) throw failure;
      return '';
    }
    return fetchPublicReadme(fullName, { preferRaw: false, fetchImpl: async (url, options) => {
      if (url !== `https://api.github.com/repos/${fullName}/readme`) throw new Error('Unexpected README endpoint');
      quota.remaining--;
      const response = await fetchImpl(url, { ...options, credentials: 'omit', redirect: 'error' });
      quota.remaining = Math.min(quota.remaining, quotaFromHeader(response.headers.get('x-ratelimit-remaining')) ?? 0);
      const retryAfter = response.headers.get('retry-after');
      if ([401, 403, 429].includes(response.status) || (retryAfter && retryAfter !== '0')) {
        await response.body?.cancel();
        throw Object.assign(new Error('README request deferred'), { status: response.status, deferred: true, retryAfter });
      }
      return response;
    } });
  };
}

// Only stable, non-sensitive codes are sent to the dashboard. Never include
// exception messages, request URLs or response bodies in run history.
export function failureReason(error) {
  const status = error?.status;
  if ([401, 403, 429, 503].includes(status)) return `http_${status}`;
  if (Number.isInteger(status) && status >= 400 && status < 600) return status >= 500 ? 'http_5xx' : 'http_4xx';
  if (error?.code === 'invalid_document') return 'invalid_document';
  const code = error?.cause?.code ?? error?.code;
  if (['TimeoutError', 'AbortError'].includes(error?.name)
      || ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(code)) return 'timeout';
  if (error instanceof TypeError || ['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH'].includes(code)) return 'network';
  return 'read_error';
}

function candidate(project, now) {
  if (project.availability !== 'available' || !Number.isFinite(Date.parse(project.fetchedAt))
      || !withinScope(project.createdAt, now) || isExcludedRepository(project)
      || categories.has(project.categoryOverride) || !(project.githubId || project.createdAt)) return false;
  const saved = currentReadmeCategory(project);
  if (saved?.status === 'unclear' && saved.engine === 'deepseek') return false;
  if (saved?.status === 'classified' && categories.has(saved.category) && saved.category !== 'uncategorized') return false;
  if (Date.parse(saved?.retryAt) > now) return false;
  return metadataClassification(project).category === 'uncategorized';
}

// Update only the README annotation, never the collector's metadata, sampling
// dates, star histories, manual overrides or the primary classification.
export async function fillReadmeCategories(snapshot, {
  now = Date.now, limit = 40, maxRuntimeMs = 45_000, pauseMs = 200,
  readme = createReadmeReader({ now }), onProgress, cacheDocument,
} = {}) {
  const start = now();
  const report = { stage: 'readme-categories', attempted: 0, classified: 0, unclear: 0, missing: 0, failed: 0 };
  if (Date.parse(snapshot.readmeRetryAt) > start) return { ...report, deferredUntil: snapshot.readmeRetryAt };
  // New or newly pushed projects first. For retries, oldest check first so
  // repeatedly missing high-star documents cannot occupy every batch.
  const lastCheck = project => Date.parse(currentReadmeCategory(project)?.checkedAt) || 0;
  const queue = snapshot.projects.filter(project => candidate(project, start))
    .sort((a, b) => lastCheck(a) - lastCheck(b) || (b.stars || 0) - (a.stars || 0));
  report.eligible = queue.length;
  const batch = queue.slice(0, limit);
  const progress = item => {
    const { attempted, classified, failed, missing, unclear } = report;
    onProgress?.({ startedAt: iso(start), planned: batch.length, attempted, classified, failed, missing, unclear }, item);
  };
  for (const project of batch) {
    if (report.attempted && pauseMs) await sleep(pauseMs);
    if (now() - start >= maxRuntimeMs) break;
    if (!report.attempted) progress();
    report.attempted++;
    const saved = currentReadmeCategory(project);
    let reason;
    const record = {
      version: README_CATEGORY_VERSION, githubId: project.githubId ?? null,
      ...(!project.githubId && { fullName: project.fullName }),
      createdAt: project.createdAt ?? null, pushedAt: project.pushedAt ?? null, checkedAt: iso(now()),
    };
    try {
      const markdown = await readme(project.fullName, project);
      const result = classifyReadme(markdown, project.name);
      if (result) {
        Object.assign(record, result, { status: 'classified' });
      } else {
        record.status = markdown?.trim() ? 'unclear' : 'missing';
        record.retryAt = iso(now() + (record.status === 'missing' ? 7 : 14) * 24 * HOUR);
        if (record.status === 'unclear' && cacheDocument) {
          try { await cacheDocument(project, markdown); }
          catch { /* Optional cache writes cannot change the rule outcome. */ }
        }
      }
    } catch (error) {
      record.status = 'failed';
      reason = failureReason(error);
      record.failures = Math.min(5, (saved?.failures || 0) + 1);
      record.retryAt = iso(now() + Math.min(24, 2 ** record.failures) * HOUR);
      if (error?.deferred) {
        const value = error.retryAfter;
        const retry = /^\d+$/.test(value) ? now() + Number(value) * 1000 : Date.parse(value);
        snapshot.readmeRetryAt = iso(Math.max(now() + HOUR, Number.isFinite(retry) ? retry : 0));
        report.deferredUntil = snapshot.readmeRetryAt;
      }
    }
    report[record.status]++;
    project.readmeCategory = record;
    progress({
      fullName: project.fullName, status: record.status,
      ...(record.category && { category: record.category }),
      ...(reason && { reason }),
      ...(record.retryAt && { retryAt: record.retryAt }),
    });
    if (report.deferredUntil) break;
  }
  return report;
}

// Both passes commit only the README annotation under the collector lock.
export async function saveCategorySnapshot(root, snapshot) {
  const primary = await openPrimaryStore({ root });
  try {
    atomicWriteJson(join(root, 'src/data/github-snapshot.json'), snapshot);
    primary?.saveSnapshot(snapshot);
    await writeDataManifest({ root });
    await verifyStoreIfEnabled(primary, { root });
  } finally { primary?.close(); }
}

export async function runReadmeBackfill({ root = ROOT, now = Date.now, recorder: injectedRecorder, ...options } = {}) {
  const data = join(root, 'src/data');
  const lock = join(data, '.sync.lock');
  if (!acquireSyncLock(lock)) return { stage: 'readme-categories', skipped: 'busy' };
  let recorder;
  try {
    recorder = injectedRecorder ?? createCategoryRecorder(root);
    const path = join(data, 'github-snapshot.json');
    const snapshot = JSON.parse(readFileSync(path, 'utf8'));
    const items = [];
    let latest;
    const report = await fillReadmeCategories(snapshot, {
      cacheDocument: (project, markdown) => cacheCategoryDocument(root, project, markdown),
      ...options, now,
      onProgress(progress, item) {
        latest = progress;
        if (item) items.push(item);
        recorder.progress(progress);
      },
    });
    if (!report.attempted) return report;
    await saveCategorySnapshot(root, snapshot);
    recorder.finish({ ...latest, at: iso(now()), ...(report.deferredUntil && { deferredUntil: report.deferredUntil }), items });
    return report;
  } finally {
    recorder?.close();
    releaseSyncLock(lock);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(await runReadmeBackfill()));
}

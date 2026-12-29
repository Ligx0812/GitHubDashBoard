import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CATEGORY_META, README_CATEGORY_VERSION, fetchPublicReadme, needsCategoryReview, withinScope } from '../src/data/github-data.js';
import { isExcludedRepository } from '../src/data/repository-exclusions.js';
import { writePrecomputed } from '../src/data/precompute.mjs';
import { acquireSyncLock, releaseSyncLock, atomicWriteJson } from './sync-github-data.mjs';
import { DAY_LIMIT, generateDeepSeekCategory, localDay, modelFailureReason, readDailyQuota } from './deepseek-summary.mjs';
import { cacheCategoryDocument, readCategoryDocument } from './category-documents.mjs';
import { createReadmeReader, failureReason, withCategorySnapshot } from './backfill-readme-categories.mjs';
import { createCategoryRecorder } from './category-runs.mjs';
import { projectId } from './readme-service.mjs';
import { readSummaryDemand } from './summary-runs.mjs';

const categories = new Set(CATEGORY_META.map(c => c.id));
const iso = ms => new Date(ms).toISOString();
const minute = 60000;
const lastWindow = 23 * 60 + 45;

// 始终保留四板块实际缺口，23:45 起仅释放预估的后续需求。
export function summaryReserve(time, missing, demand = null) {
  if (!Number.isSafeInteger(missing) || missing < 0) return DAY_LIMIT;
  const date = new Date(time);
  const elapsed = date.getHours() * 60;
  if (elapsed + date.getMinutes() >= lastWindow) return Math.min(DAY_LIMIT, missing);
  const released = Math.floor(DAY_LIMIT * elapsed / lastWindow);
  const scheduled = DAY_LIMIT - released;
  // 历史不足沿用原整点进度。低新增时最多加快一半，同时保留原预留的至少一半。
  const floor = Math.max(DAY_LIMIT - Math.floor(released * 1.5), Math.ceil(scheduled / 2));
  const future = Number.isSafeInteger(demand) && demand >= 0 ? Math.max(floor, demand) : scheduled;
  return Math.min(DAY_LIMIT, missing + future);
}

function eligible(project, now) {
  return project.categoryReviewPending === true && project.category === 'uncategorized'
    && project.availability === 'available' && !project.categoryOverride && withinScope(project.createdAt, now)
    && /^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(project.fullName) && !project.fullName.split('/').some(p => p === '.' || p === '..')
    && !isExcludedRepository(project);
}

async function cached(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

export async function documentFor(root, project, fetchImpl = fetch, readme = createReadmeReader({ fetchImpl })) {
  const saved = await readCategoryDocument(root, project);
  // A cache miss must not spend a GitHub API slot reserved for collection.
  let text = saved || await readme(project.fullName);
  // Some raw README files are symlink targets. Resolve one relative README
  // within this repository only, never follow URLs or arbitrary markdown links.
  const rawPath = text?.trim().replace(/^\.\//, '');
  if (rawPath && rawPath.length <= 180 && rawPath !== 'README.md'
      && /^(?:[\w-]+\/){0,6}README(?:[._-][a-z\d-]+)?\.md$/i.test(rawPath)) {
    text = await fetchPublicReadme(project.fullName, { rawOnly: true, rawPath, fetchImpl });
  }
  if (text !== saved && text?.trim()) await cacheCategoryDocument(root, project, text);
  return text?.slice(0, 12000);
}

function totals(planned, items) {
  const counts = { planned, attempted: items.length, classified: 0, failed: 0, missing: 0, unclear: 0 };
  for (const item of items) counts[item.status]++;
  return counts;
}

// The collector may have published or renamed a repository while the model
// was running. Re-read under the shared lock, merge only matching annotations.
async function commit({ root, now, recorder, planned, results, publish }) {
  return withCategorySnapshot(root, null, async (snapshot, save) => {
    const rows = new Map(snapshot.projects.map(p => [p.fullName, p]));
    const items = [];
    let changed = false;
    const at = iso(now());
    for (const { project, item } of results) {
      const row = rows.get(project.fullName);
      if (!row || row.createdAt !== project.createdAt || row.pushedAt !== project.pushedAt
          || (row.githubId ?? null) !== (project.githubId ?? null) || !needsCategoryReview(row)
          || isExcludedRepository(row) || !withinScope(row.createdAt, now())) continue;
      items.push(item);
      if (item.status === 'failed') continue;
      const { version, githubId, createdAt, pushedAt } = row.readmeCategory;
      row.readmeCategory = { version, githubId, createdAt, pushedAt,
        ...(!githubId && { fullName: row.fullName }), checkedAt: at, status: item.status,
        ...(item.status === 'missing' ? { retryAt: item.retryAt } : { engine: 'deepseek' }),
        ...(item.category && { category: item.category }),
      };
      changed = true;
    }
    if (changed) await save();
    const counts = totals(planned, items);
    recorder.finish({ ...counts, at, items });
    if (changed) await publish({ root, source: 'json', now: now(), categoryReview: true });
    return counts;
  });
}

// Independent lock for the slow model requests. No network calls are made
// under .sync.lock, so an in-flight review cannot block star collection.
export async function reviewCategoryBatch({
  root, cacheDir, directory, day, isCurrent, getKey, focusMissing,
  now = Date.now, generate = generateDeepSeekCategory, fetchImpl = fetch, document, publish = writePrecomputed,
}) {
  const start = now();
  const today = () => day === localDay(new Date(now()));
  if (!today() || !directory?.projects?.some(p => p.categoryReviewPending)) return;
  const quota = await readDailyQuota(cacheDir, day);
  if (quota.remaining <= summaryReserve(start, 0, 0) || !await isCurrent()) return;
  const demand = await readSummaryDemand(cacheDir, start).catch(() => null);
  if (quota.remaining <= summaryReserve(start, 0, demand)) return;
  const reserveSlots = summaryReserve(start, await focusMissing(), demand);
  if (quota.remaining <= reserveSlots) return;
  const queue = directory.projects.filter(p => eligible(p, start)).sort((a, b) => b.stars - a.stars);
  const folder = join(cacheDir, 'category-results');
  const lock = join(root, 'src/data/.category-review.lock');
  const canContinue = async () => today() && !existsSync(join(root, 'src/data/.sync.lock')) && await isCurrent();
  if (!queue.length || !await canContinue() || !acquireSyncLock(lock)) return;
  const recorder = createCategoryRecorder(root, console.warn, 'deepseek');
  const results = [];
  try {
    const readme = createReadmeReader({ fetchImpl, now });
    await mkdir(folder, { recursive: true });
    const planned = Math.min(queue.length, quota.remaining - reserveSlots, 8);
    const progress = () => recorder.progress({ startedAt: iso(start), ...totals(planned, results.map(r => r.item)) });
    for (const project of queue) {
      if (results.length >= planned || now() - start >= 60000 || !await canContinue()) break;
      const { fullName } = project;
      const path = join(folder, projectId(project) + '.json');
      const prior = await cached(path);
      if (prior?.pushedAt === project.pushedAt && Date.parse(prior?.retryAt) > now()) continue;
      if (quota.attemptedCategory(fullName) && !prior?.category) continue;
      let stage = 'read', stop = false;
      const item = { fullName };
      try {
        if (!results.length) progress();
        const markdown = document ? await document(root, project) : await documentFor(root, project, fetchImpl, readme);
        if (!markdown?.trim()) {
          item.status = 'missing';
          item.retryAt = iso(now() + 7 * 86400000);
        } else if (markdown.trim().length < 8 || /^#\s+[^\n]+$/.test(markdown.trim())) {
          // A bare heading cannot supply an excerpt that establishes purpose.
          item.status = 'unclear';
          item.reason = 'short_readme';
        } else {
          // Reuse a decision after a code-only push or a racing publication.
          // The paid cache stores neither README text nor generated prose.
          const hash = createHash('sha256').update(JSON.stringify([
            README_CATEGORY_VERSION, project.githubId, fullName, markdown.slice(0, 12000),
          ])).digest('hex');
          let category = prior?.hash === hash && categories.has(prior.category) ? prior.category : null;
          if (!category) {
            if (quota.attemptedCategory(fullName)) continue;
            stage = 'model';
            const key = await getKey();
            if (!key?.trim() || !await canContinue()) break;
            const answer = await generate({ fullName, markdown, cacheDir, apiKey: key, reserveSlots,
              expectedDay: day, now: () => new Date(now()) });
            if (answer === null) break;
            if (!categories.has(answer?.category)) throw Object.assign(new Error(), { code: 'model_invalid' });
            category = answer.category;
            stage = 'cache';
            atomicWriteJson(path, { hash, category });
          }
          item.status = category === 'uncategorized' ? 'unclear' : 'classified';
          if (item.status === 'classified') item.category = category;
        }
      } catch (error) {
        item.status = 'failed';
        item.reason = stage === 'read' ? failureReason(error) : stage === 'cache' ? 'cache_write' : modelFailureReason(error);
        const overnight = new Date(now());
        overnight.setHours(24, 0, 0, 0);
        item.retryAt = iso(stage === 'read' ? now() + 2 * 3600000 : overnight.getTime());
        stop = stage !== 'read' || error?.deferred;
        if (stage === 'read') atomicWriteJson(path, { ...prior, pushedAt: project.pushedAt, retryAt: item.retryAt });
      }
      results.push({ project, item });
      progress();
      if (stop) break;
    }
    if (results.length) return await commit({ root, now, recorder, planned, results, publish });
  } finally {
    recorder.close();
    releaseSyncLock(lock);
  }
}

// Each completed summary sweep hands off its exact directory version. The
// periodic check also releases spare capacity on days without new publications.
export function scheduleCategoryReviews(options) {
  let latest, busy = false, next = 0;
  const check = async () => {
    if (!latest || busy || Date.now() < next) return;
    busy = true;
    try {
      const result = await reviewCategoryBatch({ ...options, ...latest });
      if (result?.attempted) next = Date.now() + (result.failed ? 15 : 1) * minute;
    } catch {
      next = Date.now() + 15 * minute;
      console.warn('[README 分类] 暂停复核，稍后重试');
    } finally { busy = false; }
  };
  setInterval(check, minute).unref();
  return context => {
    latest = context;
    void check();
  };
}

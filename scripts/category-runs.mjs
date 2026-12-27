import { readFileSync, unlinkSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CATEGORY_META } from '../src/data/classification.js';
import { atomicWriteJson } from './sync-github-data.mjs';

const categories = new Map(CATEGORY_META.filter(c => c.id !== 'uncategorized').map(c => [c.id, c.label]));
const outcomes = ['classified', 'failed', 'missing', 'unclear'];
const reasons = {
  timeout: '读取 README 超时', network: '网络连接失败', http_401: '身份验证失败（HTTP 401）',
  http_403: '访问被拒绝（HTTP 403）', http_429: '请求受限（HTTP 429）',
  http_503: '服务暂不可用（HTTP 503）', http_5xx: '服务端异常（HTTP 5xx）',
  http_4xx: '请求失败（HTTP 4xx）', invalid_document: '返回的内容不是有效的 README',
  read_error: '读取 README 失败，未记录具体原因',
  model_network: '连接 DeepSeek 失败', model_timeout: 'DeepSeek 请求超时',
  model_401: 'DeepSeek 身份验证失败（401）', model_402: 'DeepSeek 余额不足（402）',
  model_403: 'DeepSeek 拒绝访问（403）', model_429: 'DeepSeek 请求限流（429）',
  model_5xx: 'DeepSeek 服务异常（5xx）', model_http: 'DeepSeek 返回异常状态',
  model_invalid: 'DeepSeek 返回的分类格式无效', model_error: '调用 DeepSeek 失败',
  cache_write: '写入本机额度或分类缓存失败',
};
const file = root => join(root, 'src/data/readme-category-runs.json');
const progressFile = (root, engine) => join(root, 'src/data', engine === 'deepseek'
  ? '.readme-model-progress.json' : '.readme-category-progress.json');
const iso = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const count = n => Number.isSafeInteger(n) && n >= 0;

function counters(event) {
  if (!event || !['planned', 'attempted', ...outcomes].every(k => count(event[k]))
      || !event.planned || event.attempted > event.planned
      || outcomes.reduce((s, k) => s + event[k], 0) !== event.attempted) return null;
  const { planned, attempted, classified, failed, missing, unclear } = event;
  return { planned, attempted, classified, failed, missing, unclear,
    engine: event.engine === 'deepseek' ? 'deepseek' : 'rules' };
}

// Keep only controlled codes, never README text, exceptions or response bodies.
function cleanRun(event) {
  const totals = counters(event);
  const at = iso(event?.at);
  if (!totals?.attempted || !at || !Array.isArray(event.items) || event.items.length !== totals.attempted) return null;
  const items = [];
  const seen = new Set();
  for (const item of event.items) {
    const { fullName, status, category, reason, retryAt } = item || {};
    if (typeof fullName !== 'string' || !/^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(fullName)
        || fullName.split('/').some(part => part === '.' || part === '..')
        || seen.has(fullName.toLowerCase()) || !outcomes.includes(status)) return null;
    seen.add(fullName.toLowerCase());
    const row = { fullName, status };
    if (status === 'classified' && categories.has(category)) row.category = category;
    if (status === 'unclear' && reason === 'short_readme') row.reason = reason;
    if (status === 'failed') row.reason = typeof reason === 'string' && Object.hasOwn(reasons, reason) ? reason : 'read_error';
    if (status !== 'classified' && iso(retryAt)) row.retryAt = iso(retryAt);
    items.push(row);
  }
  if (outcomes.some(key => items.filter(item => item.status === key).length !== totals[key])) return null;
  return { at, ...totals, recovered: event.recovered === true, deferredUntil: iso(event.deferredUntil), items };
}

function parseRuns(text) {
  const data = JSON.parse(text);
  if (!Array.isArray(data?.runs)) throw new Error('分类历史格式无效');
  return data.runs.map(cleanRun).filter(Boolean).sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 10);
}

function readPrior(root) {
  try { return parseRuns(readFileSync(file(root), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

// The collector already owns .sync.lock. A progress observation is separate
// from committed history so an interrupted write cannot report a completed run.
export function createCategoryRecorder(root, warn = console.warn, engine = 'rules') {
  let written = false;
  const protect = operation => {
    try { operation(); }
    catch { warn('无法更新 README 分类监控记录，采集和发布将继续。'); }
  };
  return {
    progress(event) {
      protect(() => {
        const totals = counters({ ...event, engine });
        if (!totals || !iso(event.startedAt)) return;
        atomicWriteJson(progressFile(root, engine), { ...totals, startedAt: iso(event.startedAt), updatedAt: new Date().toISOString() });
        written = true;
      });
    },
    finish(event) {
      protect(() => {
        if (!event?.attempted) return;
        const run = cleanRun({ ...event, engine });
        if (!run) throw new Error('分类记录格式无效');
        const runs = [run, ...readPrior(root).filter(old => old.at !== run.at)].slice(0, 10);
        atomicWriteJson(file(root), { schemaVersion: 1, runs });
      });
    },
    close() {
      if (written) protect(() => { unlinkSync(progressFile(root, engine)); written = false; });
    },
  };
}

async function readRuns(root) {
  try { return parseRuns(await readFile(file(root), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

export async function readCategoryHistory(root) {
  const runs = await readRuns(root);
  return runs.map(({ items, ...run }) => ({ ...run, items: items.map(({ fullName, status, reason, retryAt, category }) => {
    if (status === 'classified') return { fullName, status, categoryLabel: categories.get(category) ?? '已分类' };
    return { fullName, status, retryAt: retryAt ?? null,
      reason: reason === 'short_readme' ? 'README 只有标题或正文过短，未使用模型额度'
        : status === 'missing' ? (run.recovered ? '未找到 README（HTTP 404）' : '未找到 README 或文件为空')
        : status === 'unclear' ? (run.engine === 'deepseek' ? 'DeepSeek 复核后仍缺少可靠的分类依据' : '用途依据不足或多个分类得分相同')
        : reasons[reason] };
  }) }));
}

async function readProgress(root, now, engine) {
  try {
    const event = JSON.parse(await readFile(progressFile(root, engine), 'utf8'));
    const totals = counters(event);
    const age = now - Date.parse(event.updatedAt);
    // A crashed worker may leave a sample behind. Normal jobs only run for 45s.
    if (totals && iso(event.startedAt) && age >= 0 && age < 120000) return { ...totals, startedAt: iso(event.startedAt) };
  } catch { /* There is normally no active worker. */ }
  return null;
}

export async function readCategoryStatus(root, directory, now = Date.now()) {
  const [runs, rules, model] = await Promise.all([readRuns(root).catch(() => null),
    readProgress(root, now, 'rules'), readProgress(root, now, 'deepseek')]);
  const projects = directory?.projects;
  let coverage = null;
  if (Array.isArray(projects)) {
    const total = projects.length;
    const covered = projects.filter(p => categories.has(p.category)).length;
    const byReadme = projects.filter(p => p.categorySource === 'readme' && categories.has(p.category)).length;
    coverage = { total, covered, missing: total - covered, byReadme };
  }
  const { items, ...lastBackfill } = runs?.[0] ?? {};
  const modelPending = coverage ? projects.filter(p => p.category === 'uncategorized' && p.categoryReviewPending === true).length : null;
  return { coverage, modelPending, lastBackfill: items ? lastBackfill : null, active: rules || model, historyAvailable: runs !== null };
}

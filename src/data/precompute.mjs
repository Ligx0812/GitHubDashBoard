// 首屏预计算：把采集数据装配成一份紧凑、可直接渲染的派生数据集。
// 装配逻辑复用浏览器端同一份 src/data/github-data.js，保证预计算结果与页面现算结果一致；
// 产物只包含榜单与业务观察所需字段，供后续页面切换为“先读预计算、再补全量数据”。
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assembleSnapshot, growthWindowEnd } from './github-data.js';
import { BUSINESS_VERTICALS, businessMaintenanceLabel, businessWindowLabel, selectBusinessProjects } from './business-verticals.js';

export const PRECOMPUTED_FILE = 'precomputed.json';
export const DIRECTORY_FILE = 'directory.json';
export const SCHEMA_VERSION = 1;
export const PRECOMPUTED_MAX_AGE_MS = 6 * 3600000;
export const PRECOMPUTED_MAX_WINDOW_LAG_MS = 2 * 86400000;

/** 页面是否可以使用这份预计算：生成时间不超过 6 小时，统计日界不超过 2 天；缺失/无法解析视为过期。 */
export function isPrecomputedFresh(data, {
  now = Date.now(), maxAgeMs = PRECOMPUTED_MAX_AGE_MS, maxWindowLagMs = PRECOMPUTED_MAX_WINDOW_LAG_MS,
} = {}) {
  const generated = Date.parse(data?.generatedAt || '');
  if (!Number.isFinite(generated) || now - generated > maxAgeMs) return false;
  if (!data?.windowEnd) return true;
  const windowEnd = Date.parse(data.windowEnd);
  return Number.isFinite(windowEnd) && now - windowEnd <= maxWindowLagMs;
}
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

// 与 app.js 的 row()/筛选/业务面板实际读取的字段一致；新增字段时同步这里和测试。
export const PROJECT_FIELDS = Object.freeze([
  'fullName', 'htmlUrl', 'name', 'description', 'descriptionZh', 'language', 'topics',
  'stars', 'forks', 'openIssues', 'todayStars', 'weekStars', 'monthStars', 'threeDayAdded', 'weekAdded', 'monthAdded',
  'createdAt', 'pushedAt', 'fetchedAt', 'sampleDate', 'activityWindowEnd', 'activityFetchedAt',
  'availability', 'category', 'categoryLabel', 'categoryColor', 'categoryTags', 'categoryTagLabels',
  'businessTags', 'businessLabels', 'license', 'licenseRisk', 'accelerating', 'accelerationRatio', 'opportunityScore',
]);

function trimProject(project) {
  const trimmed = {};
  for (const field of PROJECT_FIELDS) if (field in project) trimmed[field] = project[field];
  return trimmed;
}

function trimList(projects) {
  return (Array.isArray(projects) ? projects : []).map(trimProject);
}

function trimBoard(board) {
  const { projects, ...rest } = board;
  return { ...rest, projects: trimList(projects) };
}

// 与 app.js 的 renderMetrics 默认视图（全部可用工程）一致。
function summarizeMetrics(available, windowEnd, now) {
  const week = available.filter(project => windowEnd && project.activityWindowEnd === windowEnd && Number.isFinite(project.weekAdded));
  const pushes = available.filter(project => project.pushedAt && Number.isFinite(Date.parse(project.pushedAt)));
  const recent = pushes.filter(project => now - Date.parse(project.pushedAt) >= 0 && now - Date.parse(project.pushedAt) <= 86_400_000);
  return { tracked: available.length, pushes: pushes.length, newToday: pushes.length ? recent.length : null, weekKnown: week.length,
    weeklyStars: week.length ? week.reduce((sum, project) => sum + project.weekAdded, 0) : null };
}
// 与 app.js 的 directoryProjects 一致：共同截止日的周新增优先，其余按总 Stars。
function sortDirectory(list, windowEnd) {
  const growth = project => windowEnd && project.activityWindowEnd === windowEnd && Number.isFinite(project.weekAdded) ? project.weekAdded : -1;
  const stars = project => Number.isFinite(project.stars) ? project.stars : -1;
  return list.slice().sort((a, b) => growth(b) - growth(a) || stars(b) - stars(a) || a.fullName.localeCompare(b.fullName));
}

/**
 * 用与浏览器相同的装配函数计算首屏数据，再把项目裁剪到页面实际读取的字段。
 * datasets: { snapshot, history, starActivity }，即三个 JSON 文件解析后的对象。
 */
export function precomputeDashboard({ snapshot: saved = {}, history = {}, starActivity = {} } = {}, { now = Date.now(), includeDirectory = false } = {}) {
  const snapshot = assembleSnapshot(Array.isArray(saved.projects) ? saved.projects : [], {
    history, starActivity, source: saved.source || 'cached', fetchedAt: saved.fetchedAt || null,
    coverage: saved.coverage || {}, warning: saved.warning ?? saved.warnings?.join('；') ?? null, now,
  });
  const projects = snapshot.projects;
  const windowEnd = growthWindowEnd(snapshot);
  const available = projects.filter(project => project.availability === 'available');
  const directory = includeDirectory ? { schemaVersion: SCHEMA_VERSION, generatedAt: new Date(now).toISOString(), windowEnd, projects: trimList(available), projectFields: [...PROJECT_FIELDS] } : null;
  return {
    directory,
    schemaVersion: SCHEMA_VERSION,
    generatedAt: new Date(now).toISOString(),
    windowEnd,
    metrics: { ...summarizeMetrics(available, windowEnd, now), lastUpdated: snapshot.lastUpdated || null },
    fetchedAt: snapshot.lastUpdated || null,
    source: snapshot.source,
    coverage: {
      registered: snapshot.coverage.registered,
      available: snapshot.coverage.available,
      unavailable: snapshot.coverage.unavailable,
      unverified: snapshot.coverage.unverified,
      addedGrowth: snapshot.coverage.addedGrowth,
    },
    stats: snapshot.stats,
    categories: snapshot.categories,
    boards: {
      surge: snapshot.surgeBoards.map(trimBoard),
      newGrowth: snapshot.newGrowthBoards.map(trimBoard),
      yearly: snapshot.yearlyTop30.map(trimBoard),
      opportunity: trimList(snapshot.opportunityTop10),
    },
    business: BUSINESS_VERTICALS.map(vertical => {
      const list = sortDirectory(selectBusinessProjects(projects, { business: vertical.id, now }), windowEnd);
      return {
        id: vertical.id,
        label: vertical.label,
        windowLabel: businessWindowLabel(now, vertical.windowYears),
        maintenanceLabel: businessMaintenanceLabel(now, vertical.maintenanceYears),
        count: list.length,
        projects: trimList(list),
      };
    }),
    projectFields: [...PROJECT_FIELDS],
  };
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

export async function loadDatasetsFromJson({ root = ROOT } = {}) {
  const dir = join(resolve(root), 'src/data');
  const [snapshot, history, starActivity] = await Promise.all([
    readJson(join(dir, 'github-snapshot.json')),
    readJson(join(dir, 'star-history.json')),
    readJson(join(dir, 'star-activity.json')),
  ]);
  return { snapshot, history, starActivity, source: 'json' };
}

export async function loadDatasetsFromStore({ root = ROOT } = {}) {
  const { openPulseStore } = await import('./pulse-store.mjs');
  const store = await openPulseStore({ root });
  try {
    const stats = store.stats();
    if (!stats.projects) throw new Error('SQLite 工作副本为空；先运行 `npm run store import` 或直接用 --source json');
    const rendered = store.renderJson();
    return {
      snapshot: JSON.parse(rendered['github-snapshot.json']),
      history: JSON.parse(rendered['star-history.json']),
      starActivity: JSON.parse(rendered['star-activity.json']),
      source: 'sqlite',
    };
  } finally {
    store.close();
  }
}

/** auto：数据库存在且有数据时用数据库，否则退回 JSON。 */
export async function loadDatasets({ root = ROOT, source = 'auto' } = {}) {
  if (!['auto', 'db', 'json'].includes(source)) throw new Error(`未知数据源: ${source}`);
  if (source === 'json') return loadDatasetsFromJson({ root });
  if (source === 'db') return loadDatasetsFromStore({ root });
  const { defaultDbPath } = await import('./pulse-store.mjs');
  try { await stat(defaultDbPath(resolve(root))); return await loadDatasetsFromStore({ root }); }
  catch { return loadDatasetsFromJson({ root }); }
}

async function writeFileAtomic(path, text) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, text, 'utf8');
    for (let attempt = 0; ; attempt += 1) {
      try { await rename(temporary, path); break; }
      catch (error) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 6) throw error;
        await new Promise(resolveDelay => setTimeout(resolveDelay, 50 * 2 ** attempt));
      }
    }
  } finally {
    try { await unlink(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

/** 计算并（默认）写入 <root>/src/data/precomputed.json，返回统计信息。 */
export async function writePrecomputed({ root = ROOT, source = 'auto', out = null, now = Date.now(), dryRun = false } = {}) {
  const datasets = await loadDatasets({ root, source });
  const data = precomputeDashboard(datasets, { now, includeDirectory: true });
  const { directory, ...precomputed } = data;
  const text = `${JSON.stringify(precomputed, null, 2)}\n`;
  const path = out ? resolve(out) : join(resolve(root), 'src/data', PRECOMPUTED_FILE);
  const directoryPath = out ? join(dirname(resolve(out)), DIRECTORY_FILE) : join(resolve(root), 'src/data', DIRECTORY_FILE);
  const directoryText = `${JSON.stringify(directory, null, 2)}\n`;
  if (!dryRun) { await writeFileAtomic(path, text); await writeFileAtomic(directoryPath, directoryText); }
  return {
    path,
    directoryPath,
    directoryBytes: Buffer.byteLength(directoryText),
    source: datasets.source,
    bytes: Buffer.byteLength(text),
    projects: data.stats?.projects ?? 0,
    boards: { surge: data.boards.surge.length, newGrowth: data.boards.newGrowth.length, yearly: data.boards.yearly.length },
    windowEnd: data.windowEnd,
    dryRun,
  };
}

export async function readPrecomputed({ root = ROOT } = {}) {
  return readJson(join(resolve(root), 'src/data', PRECOMPUTED_FILE));
}

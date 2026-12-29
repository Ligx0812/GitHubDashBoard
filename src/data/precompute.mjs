// 首屏预计算：把采集数据装配成一份紧凑、可直接渲染的派生数据集。
// 装配逻辑复用浏览器端同一份 src/data/github-data.js，保证预计算结果与页面现算结果一致；
// 产物只包含榜单与业务观察所需字段，供后续页面切换为“先读预计算、再补全量数据”。
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assembleSnapshot, growthWindowEnd, needsCategoryReview } from './github-data.js';
import { coversLatestWindow } from './star-activity.js';
import { metadataCoverage } from './collection-coverage.js';
import { BUSINESS_VERTICALS, businessMaintenanceLabel, businessWindowLabel, selectBusinessProjects } from './business-verticals.js';

export const PRECOMPUTED_FILE = 'precomputed.json';
export const DIRECTORY_FILE = 'directory.json';
// 静态精简模式：目录拆成固定大小的块，页面先取索引 + 第一块，其余按需（翻页/筛选/后台预取）加载。
export const DIRECTORY_CHUNK_SIZE = 800;
export const DIRECTORY_DIRECTORY = 'directory';
export const DIRECTORY_INDEX_FILE = 'index.json';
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
  'createdAt', 'pushedAt', 'pushHistory', 'fetchedAt', 'sampleDate', 'activityWindowEnd', 'activityFetchedAt',
  'availability', 'category', 'categoryLabel', 'categoryColor', 'categoryTags', 'categoryTagLabels',
  'categoryOverride', 'categorySource', 'readmeCategory', 'githubId', 'categoryReviewPending',
  'businessTags', 'businessLabels', 'license', 'licenseRisk', 'accelerating', 'accelerationRatio', 'opportunityScore',
]);

function trimProject(project) {
  const trimmed = {};
  for (const field of PROJECT_FIELDS) {
    // Publish identity only for classified or pending README records.
    // Keep failures and retry bookkeeping out of the directory.
    if (field === 'categoryReviewPending') continue;
    if (project.categorySource !== 'readme' && (field === 'readmeCategory' || field === 'githubId')) continue;
    if (field in project) trimmed[field] = project[field];
  }
  if (project.category === 'uncategorized' && needsCategoryReview(project)) {
    trimmed.categoryReviewPending = true;
    trimmed.githubId = project.githubId;
  }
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
  // 采集进度与 historyCoverage 一致，周榜仍可单独使用月历史尚未齐全的工程。
  const historyCompleteCount = coversLatestWindow(windowEnd, now)
    ? week.filter(project => Number.isFinite(project.monthAdded)).length : 0;
  const pushes = available.filter(project => project.pushedAt && Number.isFinite(Date.parse(project.pushedAt)));
  const recent = pushes.filter(project => now - Date.parse(project.pushedAt) >= 0 && now - Date.parse(project.pushedAt) <= 86_400_000);
  return { tracked: available.length, pushes: pushes.length, newToday: pushes.length ? recent.length : null, weekKnown: week.length, historyCompleteCount,
    metadata: metadataCoverage(available, now).metrics,
    weeklyStars: week.length ? week.reduce((sum, project) => sum + project.weekAdded, 0) : null };
}
// 与 app.js 的 directoryProjects / serve.mjs 的 orderDirectory 完全一致：
// 共同截止日的周新增优先，其余按总 Stars，最后按 fullName 保证确定性。
export function orderDirectoryProjects(projects, windowEnd) {
  const growth = project => windowEnd && project.activityWindowEnd === windowEnd && Number.isFinite(project.weekAdded) ? project.weekAdded : -1;
  const stars = project => Number.isFinite(project.stars) ? project.stars : -1;
  return (Array.isArray(projects) ? projects : []).slice()
    .sort((a, b) => growth(b) - growth(a) || stars(b) - stars(a) || a.fullName.localeCompare(b.fullName));
}
function sortDirectory(list, windowEnd) { return orderDirectoryProjects(list, windowEnd); }

/**
 * 把目录工程按页面顺序切块：返回 index（写入目录/index.json）与每块内容（写入 chunk-xxx.json）。
 * 块内对象就是 directory.json 里同一个裁剪后的工程对象，页面按索引拼接/翻页时无需再排序。
 */
export function buildDirectoryChunks(projects, { windowEnd = null, generatedAt = new Date().toISOString(), chunkSize = DIRECTORY_CHUNK_SIZE } = {}) {
  if (!Number.isSafeInteger(chunkSize) || chunkSize < 1) throw new Error(`chunkSize 必须是正整数: ${chunkSize}`);
  const ordered = orderDirectoryProjects(projects, windowEnd);
  const chunks = [];
  for (let offset = 0; offset < ordered.length; offset += chunkSize) {
    const items = ordered.slice(offset, offset + chunkSize);
    chunks.push({
      path: `chunk-${String(chunks.length).padStart(3, '0')}.json`,
      count: items.length,
      first: items[0]?.fullName ?? null,
      last: items[items.length - 1]?.fullName ?? null,
      projects: items,
    });
  }
  return {
    index: {
      schemaVersion: SCHEMA_VERSION,
      generatedAt,
      windowEnd: windowEnd ?? null,
      total: ordered.length,
      chunkSize,
      projectFields: [...PROJECT_FIELDS],
      chunks: chunks.map(({ path, count, first, last }) => ({ path, count, first, last })),
    },
    chunks,
  };
}

function assembleDatasets({ snapshot: saved = {}, history = {}, starActivity = {} } = {}, now) {
  return assembleSnapshot(Array.isArray(saved.projects) ? saved.projects : [], {
    history, starActivity, source: saved.source || 'cached', fetchedAt: saved.fetchedAt || null,
    coverage: saved.coverage || {}, warning: saved.warning ?? saved.warnings?.join('；') ?? null, now,
  });
}

/**
 * 用与浏览器相同的装配函数计算首屏数据，再把项目裁剪到页面实际读取的字段。
 * datasets: { snapshot, history, starActivity }，即三个 JSON 文件解析后的对象。
 */
export function precomputeDashboard(datasets, { now = Date.now(), includeDirectory = false } = {}) {
  return dashboardFromSnapshot(assembleDatasets(datasets, now), includeDirectory);
}

function dashboardFromSnapshot(snapshot, includeDirectory) {
  const { projects, now } = snapshot;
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
  const store = await openPulseStore({ root, readOnly: true });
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

// 与榜单共用身份归一、收录范围和共同截止日。保留装配结果供发布复用。
function rankingCandidate(datasets, now) {
  const snapshot = assembleDatasets(datasets, now);
  const windowEnd = growthWindowEnd(snapshot);
  let sampledAt = 0;
  for (const project of snapshot.projects) {
    if (project.availability !== 'available' || project.activityWindowEnd !== windowEnd) continue;
    if (!Number.isFinite(project.weekAdded) && !Number.isFinite(project.monthAdded)) continue;
    sampledAt = Math.max(sampledAt, Date.parse(project.activityFetchedAt));
  }
  return { datasets, snapshot, cutoff: sampledAt ? Date.parse(windowEnd) : 0,
    sampledAt, metadata: Date.parse(snapshot.lastUpdated) || 0 };
}

/** auto 整套选择数据源，避免把一个来源的仓库身份和另一个来源的历史混用。 */
async function selectDatasets({ root = ROOT, source = 'auto', now = Date.now() } = {}) {
  if (!['auto', 'db', 'json'].includes(source)) throw new Error(`未知数据源: ${source}`);
  if (source === 'json') return { datasets: await loadDatasetsFromJson({ root }) };
  if (source === 'db') return { datasets: await loadDatasetsFromStore({ root }) };
  const { defaultDbPath } = await import('./pulse-store.mjs');
  let db, json;
  try {
    await stat(defaultDbPath(resolve(root)));
    db = rankingCandidate(await loadDatasetsFromStore({ root }), now);
  } catch { return { datasets: await loadDatasetsFromJson({ root }) }; }
  try {
    const datasets = await loadDatasetsFromJson({ root });
    if (!Array.isArray(datasets.snapshot?.projects) || !datasets.starActivity?.repositories) return db;
    json = rankingCandidate(datasets, now);
  } catch { return db; }
  const difference = json.cutoff - db.cutoff || json.sampledAt - db.sampledAt || json.metadata - db.metadata;
  return difference > 0 ? json : db;
}

export async function loadDatasets(options) {
  return (await selectDatasets(options)).datasets;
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

// 工程变少时旧块会留在磁盘上；索引不再引用它们。清理是 best effort：静态服务或杀毒软件
// 偶尔仍占用旧文件时只跳过，不影响本次预计算结果。
async function removeStaleChunks(directory, keep) {
  let names;
  try { names = await readdir(directory); } catch { return; }
  for (const name of names) {
    const match = /^chunk-(\d+)\.json$/.exec(name);
    if (!match || Number(match[1]) < keep) continue;
    try { await unlink(join(directory, name)); } catch { /* 下次预计算再清理。 */ }
  }
}

/**
 * 计算并（默认）写入 <root>/src/data/precomputed.json、directory.json 与按块目录
 * <root>/src/data/directory/{index.json,chunk-xxx.json}，返回统计信息。
 * dry-run 只计算与报告，不写也不删任何文件。
 */
export async function writePrecomputed({ root = ROOT, source = 'auto', out = null, now = Date.now(), dryRun = false, chunkSize = DIRECTORY_CHUNK_SIZE, categoryReview = false } = {}) {
  const { datasets, snapshot } = await selectDatasets({ root, source, now });
  const data = dashboardFromSnapshot(snapshot ?? assembleDatasets(datasets, now), true);
  const { directory, ...precomputed } = data;
  if (categoryReview) directory.categoryReview = true;
  const text = `${JSON.stringify(precomputed, null, 2)}\n`;
  const path = out ? resolve(out) : join(resolve(root), 'src/data', PRECOMPUTED_FILE);
  const directoryPath = out ? join(dirname(resolve(out)), DIRECTORY_FILE) : join(resolve(root), 'src/data', DIRECTORY_FILE);
  const directoryText = `${JSON.stringify(directory, null, 2)}\n`;
  const { index, chunks } = buildDirectoryChunks(directory?.projects || [], {
    windowEnd: data.windowEnd, generatedAt: data.generatedAt, chunkSize,
  });
  const directoryDirectory = join(dirname(directoryPath), DIRECTORY_DIRECTORY);
  const indexPath = join(directoryDirectory, DIRECTORY_INDEX_FILE);
  const indexText = `${JSON.stringify(index, null, 2)}\n`;
  const chunkTexts = chunks.map(chunk => `${JSON.stringify(chunk.projects, null, 2)}\n`);
  const chunkBytes = chunkTexts.reduce((total, chunkText) => total + Buffer.byteLength(chunkText), 0);
  const chunkPaths = chunks.map(chunk => join(directoryDirectory, chunk.path));
  if (!dryRun) {
    await writeFileAtomic(path, text);
    await writeFileAtomic(directoryPath, directoryText);
    await writeFileAtomic(indexPath, indexText);
    for (let position = 0; position < chunks.length; position += 1) {
      await writeFileAtomic(chunkPaths[position], chunkTexts[position]);
    }
    // 工程变少时旧块会留在磁盘上；索引不再引用它们，这里清掉避免静态部署继续发布旧数据。
    await removeStaleChunks(directoryDirectory, chunks.length);
  }
  return {
    path,
    directoryPath,
    directoryBytes: Buffer.byteLength(directoryText),
    directoryIndexPath: indexPath,
    directoryIndexBytes: Buffer.byteLength(indexText),
    directoryChunks: chunks.length,
    directoryChunkBytes: chunkBytes,
    directoryChunkPaths: chunkPaths,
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

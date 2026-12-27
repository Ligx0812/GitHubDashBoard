import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { dirname, resolve, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { gzipSync } from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.PORT || 4173);
const host = process.env.HOST || '127.0.0.1';
const publicFiles = new Set(['index.html', 'help.html', 'app.js', 'styles.css', 'favicon.svg', 'src/data/github-data.js', 'src/data/business-verticals.js', 'src/data/business-seeds.js', 'src/data/repository-exclusions.js', 'src/data/history.js', 'src/data/star-activity.js', 'src/data/repository-state.js', 'src/data/star-activity.json', 'src/data/github-snapshot.json', 'src/data/star-history.json', 'src/data/precomputed.json', 'src/data/directory.json', 'src/data/status.json']);
// 静态分块精简模式的目录索引与块只暴露固定命名格式，其余 src/data/directory 内容仍不可读。
const STATIC_DIRECTORY_FILE = /^src\/data\/directory\/(?:index|chunk-\d{3,})\.json$/;
const isPublicFile = (name) => publicFiles.has(name) || STATIC_DIRECTORY_FILE.test(name);
publicFiles.add('src/data/push-activity.js');
publicFiles.add('src/data/classification.js');
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json; charset=utf-8' };
// Text assets compress ~6-15x; binary (none here) would be skipped.
const COMPRESSIBLE = new Set(['.json', '.js', '.css', '.html', '.svg']);
// Cache keyed by path+mtime so collector overwrites produce a fresh gzip.
const gzipCache = new Map();

function maybeGzip(buffer, path, mtimeMs, acceptEncoding) {
  if (!COMPRESSIBLE.has(extname(path).toLowerCase())) return { buffer, headers: {} };
  if (!/\bgzip\b/.test(acceptEncoding || '')) return { buffer, headers: {} };
  const key = `${path}:${mtimeMs}`;
  const cached = gzipCache.get(key);
  if (cached) return { buffer: cached, headers: { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } };
  // Drop stale entries for this path to keep memory bounded.
  for (const staleKey of gzipCache.keys()) if (staleKey.startsWith(`${path}:`)) gzipCache.delete(staleKey);
  const gz = gzipSync(buffer, { level: 6 });
  const chosen = gz.length < buffer.length ? gz : buffer;
  if (chosen === gz) {
    gzipCache.set(key, gz);
    return { buffer: gz, headers: { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } };
  }
  return { buffer, headers: { Vary: 'Accept-Encoding' } };
}

// 数据文件由采集器原子替换，mtime+size 变化即代表新版本；条件请求命中时省掉读文件与传输。
function entityTag(info) {
  return `W/"${Math.trunc(info.mtimeMs).toString(16)}-${info.size.toString(16)}"`;
}

function notModified(request, etag, mtimeMs) {
  const ifNoneMatch = request.headers['if-none-match'];
  if (ifNoneMatch) {
    const target = etag.replace(/^W\//, '');
    return ifNoneMatch.split(',').some(raw => {
      const tag = raw.trim();
      if (!tag) return false;
      if (tag === '*') return true;
      return tag.replace(/^W\//, '') === target;
    });
  }
  const ifModifiedSince = request.headers['if-modified-since'];
  if (ifModifiedSince) {
    const since = Date.parse(ifModifiedSince);
    if (Number.isFinite(since)) return Math.floor(mtimeMs / 1000) * 1000 <= since;
  }
  return false;
}

let directoryCache = null;
async function loadDirectoryEntry() {
  const path = resolve(root, 'src/data/directory.json');
  const info = await stat(path);
  if (directoryCache && directoryCache.mtimeMs === info.mtimeMs) return directoryCache;
  const value = JSON.parse(await readFile(path, 'utf8'));
  if (!Array.isArray(value.projects)) throw new Error('directory.json 结构无效');
  directoryCache = { mtimeMs: info.mtimeMs, value };
  return directoryCache;
}
async function loadDirectory() { return (await loadDirectoryEntry()).value; }
function orderDirectory(projects) {
  const end = growthWindowEnd({ projects });
  const growth = project => end && project.activityWindowEnd === end && Number.isFinite(project.weekAdded) ? project.weekAdded : -1;
  const stars = project => Number.isFinite(project.stars) ? project.stars : -1;
  return projects.slice().sort((a, b) => growth(b) - growth(a) || stars(b) - stars(a) || a.fullName.localeCompare(b.fullName));
}
// 目录分页 API：与页面同一套排序和筛选规则，供后续精简模式按页取数。
async function serveDirectoryApi(request, response, url) {
  try {
    const page = Number(url.searchParams.get('page') || '1');
    const pageSize = Number(url.searchParams.get('pageSize') || '15');
    if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) {
      response.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      return response.end(JSON.stringify({ error: 'page 必须 ≥1，pageSize 必须在 1–100' }));
    }
    const { growthWindowEnd, projectMatches } = await import('../src/data/github-data.js');
    const directory = await loadDirectory();
    const end = growthWindowEnd({ projects: directory.projects });
    const growth = project => end && project.activityWindowEnd === end && Number.isFinite(project.weekAdded) ? project.weekAdded : -1;
    const stars = project => Number.isFinite(project.stars) ? project.stars : -1;
    const ordered = directory.projects.slice().sort((a, b) => growth(b) - growth(a) || stars(b) - stars(a) || a.fullName.localeCompare(b.fullName));
    const filtered = ordered.filter(project => projectMatches(project, {
      category: url.searchParams.get('category') || 'all', query: url.searchParams.get('query') || '',
    }));
    const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
    const current = Math.min(page, pages);
    const start = (current - 1) * pageSize;
    response.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    });
    response.end(JSON.stringify({
      schemaVersion: 1, generatedAt: directory.generatedAt || null, windowEnd: directory.windowEnd || null,
      total: filtered.length, page: current, pageSize, pages, projects: filtered.slice(start, start + pageSize),
    }));
  } catch (error) {
    const status = error.code === 'ENOENT' ? 404 : 500;
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ error: error.message }));
  }
}

// 榜单接口：用与页面完全相同的装配/筛选函数从 directory.json 现算，
// 精简模式因此只需要预计算 + 本接口 + /api/directory，不再下载 16.7 MB 目录文件。
const boardCache = new Map();
const BOARD_CACHE_LIMIT = 8;
// 与页面 directoryProjects / precompute sortDirectory 一致：共同截止日的周新增优先，其余按 Stars。
function sortDirectory(projects, windowEnd) {
  const growth = project => windowEnd && project.activityWindowEnd === windowEnd && Number.isFinite(project.weekAdded) ? project.weekAdded : -1;
  const stars = project => Number.isFinite(project.stars) ? project.stars : -1;
  return projects.slice().sort((a, b) => growth(b) - growth(a) || stars(b) - stars(a) || a.fullName.localeCompare(b.fullName));
}
// select* 会附上 rank；页面用行号渲染，这里保持与 precomputed.json 相同的裁剪字段。
function stripRank(projects) {
  return projects.map(({ rank, ...project }) => project);
}
async function buildBoardsPayload(directory, { category, query, now }) {
  const { NEW_GROWTH_BOARDS, SURGE_BOARDS, growthWindowEnd, projectMatches, selectNewProjectGrowth, selectSurgeProjects, selectYearlyTop30 } = await import('../src/data/github-data.js');
  const { BUSINESS_VERTICALS, businessMaintenanceLabel, businessWindowLabel, selectBusinessProjects } = await import('../src/data/business-verticals.js');
  const snapshot = { projects: directory.projects, now };
  const windowEnd = directory.windowEnd || growthWindowEnd(snapshot) || null;
  const options = { category, query, windowEnd };
  const surgeBoards = SURGE_BOARDS.map(board => {
    const view = selectSurgeProjects(snapshot, { ...board, ...options });
    return { ...view, projects: stripRank(view.projects) };
  });
  const newGrowthBoards = NEW_GROWTH_BOARDS.map(board => {
    const view = selectNewProjectGrowth(snapshot, { ...board, ...options });
    return { ...view, projects: stripRank(view.projects) };
  });
  const yearlyTop30 = selectYearlyTop30(snapshot, { category, query })
    .map(group => ({ ...group, projects: stripRank(group.projects) }));
  // 与 app.js 的 sorted(list, 'opportunityScore', 10) 一致：先按领域/搜索过滤，再取前十。
  const opportunity = directory.projects
    .filter(project => project.availability === 'available' && projectMatches(project, { category, query }) && Number.isFinite(project.opportunityScore))
    .sort((a, b) => b.opportunityScore - a.opportunityScore
      || (Number.isFinite(b.stars) ? b.stars : -1) - (Number.isFinite(a.stars) ? a.stars : -1)
      || a.fullName.localeCompare(b.fullName))
    .slice(0, 10);
  // 业务面板与页面一致：忽略领域筛选，只看搜索词；count 为未过滤总数。
  const business = BUSINESS_VERTICALS.map(vertical => {
    const all = selectBusinessProjects(directory.projects, { business: vertical.id, now });
    const list = query ? selectBusinessProjects(directory.projects, { business: vertical.id, query, now }) : all;
    return {
      id: vertical.id,
      label: vertical.label,
      windowLabel: businessWindowLabel(now, vertical.windowYears),
      maintenanceLabel: businessMaintenanceLabel(now, vertical.maintenanceYears),
      count: all.length,
      filteredCount: list.length,
      projects: sortDirectory(list, windowEnd),
    };
  });
  return { schemaVersion: 1, generatedAt: directory.generatedAt || null, windowEnd, surgeBoards, newGrowthBoards, yearlyTop30, opportunity, business };
}
async function serveBoardsApi(request, response, url) {
  try {
    const category = url.searchParams.get('category') || 'all';
    const query = url.searchParams.get('query') || '';
    // 只接受页面实际使用的筛选值；未知领域或超长搜索词直接 400，避免无意义的全量扫描。
    const { CATEGORY_META } = await import('../src/data/github-data.js');
    const validCategory = category === 'all' || CATEGORY_META.some(meta => meta.id === category);
    if (!validCategory || query.length > 200) {
      response.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      return response.end(JSON.stringify({ error: 'category 无效或 query 超过 200 字符' }));
    }
    const entry = await loadDirectoryEntry();
    const now = Date.now();
    // 工作副本更新（mtime 变化）或跨天后重新计算；同一筛选的重复请求直接复用。
    const cacheKey = `${entry.mtimeMs}:${new Date(now).toISOString().slice(0, 10)}:${category}:${query}`;
    let payload = boardCache.get(cacheKey);
    if (!payload) {
      payload = await buildBoardsPayload(entry.value, { category, query, now });
      if (boardCache.size >= BOARD_CACHE_LIMIT) boardCache.delete(boardCache.keys().next().value);
      boardCache.set(cacheKey, payload);
    }
    response.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    });
    response.end(JSON.stringify(payload));
  } catch (error) {
    const status = error.code === 'ENOENT' ? 404 : 500;
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ error: error.message }));
  }
}

let collecting = false;
const collectionInterval = 2 * 60 * 60 * 1000;
async function collectIfDue() {
  if (collecting || process.env.GITHUB_PULSE_AUTOSYNC !== '1') return;
  try {
    const saved = JSON.parse(await readFile(resolve(root, 'src/data/github-snapshot.json'), 'utf8'));
    const last = Date.parse(saved.sync?.startedAt || saved.fetchedAt || '');
    if (Number.isFinite(last) && Date.now() - last < collectionInterval) return;
  } catch { /* The collector will report a malformed or unavailable snapshot. */ }
  collecting = true;
  const child = spawn(process.execPath, [resolve(root, 'scripts/sync-scheduled.mjs'), '--profile', 'hot', '--budget', '800', '--translate-limit', '0'], { cwd: root, windowsHide: true, stdio: ['ignore', 'inherit', 'inherit'] });
  child.once('error', (error) => { collecting = false; console.error(`Background collection could not start: ${error.message}`); });
  child.once('exit', (code) => { collecting = false; if (code) console.warn('Background collection did not complete; saved observations are retained.'); });
}
// Server lifetime owns local collection; closing the server stops future runs.
// No system task or credential is installed. Existing API budgets still apply.
setInterval(collectIfDue, collectionInterval).unref();
const server = createServer(async (request, response) => {
  try {
    if (!['GET', 'HEAD'].includes(request.method)) { response.writeHead(405); return response.end(); }
    const requestUrl = new URL(request.url, 'http://localhost');
    if (requestUrl.pathname === '/api/directory') return serveDirectoryApi(request, response, requestUrl);
    if (requestUrl.pathname === '/api/boards') return serveBoardsApi(request, response, requestUrl);
    const name = decodeURIComponent(requestUrl.pathname).replace(/^\/+/, '') || 'index.html';
    const path = resolve(root, name);
    if (!path.startsWith(root + sep) || !isPublicFile(name)) { response.writeHead(404); return response.end('Not found'); }
    const info = await stat(path);
    if (!info.isFile()) throw new Error('Not a file');
    const etag = entityTag(info);
    const lastModified = info.mtime.toUTCString();
    if (notModified(request, etag, info.mtimeMs)) {
      response.writeHead(304, { 'Cache-Control': 'no-cache', ETag: etag, 'Last-Modified': lastModified });
      return response.end();
    }
    const raw = await readFile(path);
    const acceptEncoding = request.headers['accept-encoding'] || '';
    const { buffer, headers: encHeaders } = maybeGzip(raw, path, info.mtimeMs, acceptEncoding);
    response.writeHead(200, {
      'Content-Type': types[extname(path)] || 'application/octet-stream',
      'Content-Length': buffer.length,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      ETag: etag,
      'Last-Modified': lastModified,
      ...encHeaders,
    });
    response.end(request.method === 'HEAD' ? undefined : buffer);
  } catch { response.writeHead(404); response.end('Not found'); }
});
server.listen(port, host, () => {
  const address = server.address();
  const actualPort = address && typeof address === 'object' ? address.port : port;
  console.log(`GitHub Pulse: http://${host}:${actualPort}`);
  collectIfDue();
});

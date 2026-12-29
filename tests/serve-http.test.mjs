import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { request } from 'node:http';
import { gunzipSync } from 'node:zlib';

// 榜单接口用共同截止日筛选，固定日期会让测试随时间漂移；这里以当天 UTC 零点为窗口。
const WINDOW_END = (() => { const date = new Date(); date.setUTCHours(0, 0, 0, 0); return date.toISOString(); })();
const hoursAgo = (hours) => new Date(Date.now() - hours * 3600000).toISOString();
const DIRECTORY_PROJECTS = [
  { fullName: 'owner/star', name: 'star', stars: 50, availability: 'available', category: 'web',
    weekAdded: 3, threeDayAdded: 1, monthAdded: 5, activityWindowEnd: WINDOW_END,
    createdAt: hoursAgo(48), pushedAt: hoursAgo(2), fetchedAt: hoursAgo(1),
    businessTags: ['ecommerce'], businessLabels: ['电商'], opportunityScore: 60 },
  { fullName: 'owner/ai', name: 'ai', stars: 10, availability: 'available', category: 'ai',
    weekAdded: 9, threeDayAdded: 4, monthAdded: 12, activityWindowEnd: WINDOW_END,
    createdAt: hoursAgo(60), pushedAt: hoursAgo(3), fetchedAt: hoursAgo(1),
    businessTags: [], businessLabels: [], opportunityScore: 80 },
];

const PUBLIC_FILES = {
  'index.html': '<!doctype html><title>GitHub Pulse</title><main>dashboard</main>',
  'help.html': '<!doctype html><title>帮助</title>',
  'app.js': 'console.log("github-pulse");\n'.repeat(200),
  'styles.css': 'body { color: #111; }\n'.repeat(50),
  'favicon.svg': '<svg xmlns="http://www.w3.org/2000/svg"><rect width="16" height="16"/></svg>',
  'src/data/github-snapshot.json': JSON.stringify({ schemaVersion: 1, projects: [] }),
  'src/data/star-history.json': '{}',
  'src/data/star-activity.json': JSON.stringify({ schemaVersion: 1, repositories: {}, status: {} }),
  'src/data/github-data.js': 'export const value = 1;\n',
  'src/data/business-verticals.js': 'export const BUSINESS_VERTICALS = [];\n',
  'src/data/business-seeds.js': 'export const BUSINESS_SEEDS = {};\n',
  'src/data/repository-exclusions.js': 'export const EXCLUDED = [];\n',
  'src/data/history.js': 'export const DAY_MS = 86400000;\n',
  'src/data/star-activity.js': 'export const emptyStarActivity = () => ({});\n',
  'src/data/repository-state.js': 'export const mergeRepositoryRows = rows => rows;\n',
  'src/data/precomputed.json': JSON.stringify({ schemaVersion: 1, stats: { projects: 0 } }),
  'src/data/directory.json': JSON.stringify({ schemaVersion: 1, generatedAt: new Date().toISOString(), windowEnd: null, projects: DIRECTORY_PROJECTS }),
  'src/data/directory/index.json': JSON.stringify({ schemaVersion: 1, generatedAt: new Date().toISOString(), windowEnd: null, total: 2, chunkSize: 800,
    projectFields: [], chunks: [{ path: 'chunk-000.json', count: 2, first: 'owner/ai', last: 'owner/star' }] }),
  'src/data/directory/chunk-000.json': JSON.stringify(DIRECTORY_PROJECTS),
};

async function startServer(t) {
  const root = mkdtempSync(join(tmpdir(), 'pulse-serve-http-'));
  let child;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, 'exit');
    }
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(root, 'scripts'));
  mkdirSync(join(root, 'src/data/directory'), { recursive: true });
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  for (const file of readdirSync(new URL('../scripts', import.meta.url))) {
    if (file.endsWith('.mjs')) writeFileSync(join(root, 'scripts', file), readFileSync(new URL('../scripts/' + file, import.meta.url)));
  }
  for (const [file, content] of Object.entries(PUBLIC_FILES)) writeFileSync(join(root, file), content);
  for (const file of readdirSync(new URL('../src/data', import.meta.url))) {
    if (file.endsWith('.js')) writeFileSync(join(root, 'src/data', file), readFileSync(new URL('../src/data/' + file, import.meta.url)));
  }
  child = spawn(process.execPath, ['scripts/serve.mjs'], {
    cwd: root,
    env: { HOST: '127.0.0.1', PORT: '0', GITHUB_PULSE_AUTOSYNC: '0',
      GITHUB_PULSE_DASHBOARD_QUOTA: '0', GITHUB_PULSE_SUMMARY_BACKFILL: '0' },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const port = await new Promise((resolveReady, reject) => {
    const timer = setTimeout(() => reject(new Error('server did not start')), 5000);
    let seen = '';
    child.stdout.on('data', data => {
      seen += String(data);
      const match = seen.match(/GitHub Pulse: http:\/\/127\.0\.0\.1:(\d+)/);
      if (match) { clearTimeout(timer); resolveReady(Number(match[1])); }
    });
    child.once('error', error => { clearTimeout(timer); reject(error); });
  });
  return { root, port };
}

function httpRequest(port, path, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolveResponse, reject) => {
    const call = request({ host: '127.0.0.1', port, path, method, headers }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolveResponse({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
    });
    call.once('error', reject);
    call.end();
  });
}

test('静态文件响应带 ETag、Last-Modified 与安全头', async t => {
  const { port } = await startServer(t);
  const response = await httpRequest(port, '/');
  assert.equal(response.status, 200);
  assert.match(response.headers['content-type'], /text\/html/);
  assert.match(response.headers.etag, /^W\/"[0-9a-f]+-[0-9a-f]+"$/);
  assert.ok(Number.isFinite(Date.parse(response.headers['last-modified'])));
  assert.equal(response.headers['cache-control'], 'no-cache');
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  assert.equal(response.headers['referrer-policy'], 'no-referrer');
  assert.match(response.body.toString('utf8'), /GitHub Pulse/);
  const precomputed = await httpRequest(port, '/src/data/precomputed.json');
  assert.equal(precomputed.status, 200);
  assert.match(precomputed.headers['content-type'], /application\/json/);
  const index = await httpRequest(port, '/src/data/directory/index.json');
  assert.equal(index.status, 200);
  assert.match(index.headers['content-type'], /application\/json/);
  const chunk = await httpRequest(port, '/src/data/directory/chunk-000.json');
  assert.equal(chunk.status, 200);
  const monitor = await httpRequest(port, '/src/data/collection-monitor.js');
  assert.equal(monitor.status, 200);
  assert.match(monitor.headers['content-type'], /text\/javascript/);
  assert.deepEqual(monitor.body, readFileSync(new URL('../src/data/collection-monitor.js', import.meta.url)));
});

test('If-None-Match 命中时返回 304 且无响应体', async t => {
  const { port } = await startServer(t);
  const first = await httpRequest(port, '/app.js');
  assert.equal(first.status, 200);
  const etag = first.headers.etag;
  assert.ok(etag);
  const second = await httpRequest(port, '/app.js', { headers: { 'if-none-match': etag } });
  assert.equal(second.status, 304);
  assert.equal(second.body.length, 0);
  assert.equal(second.headers.etag, etag);
  const wildcard = await httpRequest(port, '/app.js', { headers: { 'if-none-match': '*' } });
  assert.equal(wildcard.status, 304);
  const other = await httpRequest(port, '/app.js', { headers: { 'if-none-match': 'W/"other"' } });
  assert.equal(other.status, 200);
});

test('If-Modified-Since 命中时返回 304，过期时间返回 200', async t => {
  const { port } = await startServer(t);
  const first = await httpRequest(port, '/styles.css');
  const lastModified = first.headers['last-modified'];
  assert.ok(lastModified);
  const fresh = await httpRequest(port, '/styles.css', { headers: { 'if-modified-since': lastModified } });
  assert.equal(fresh.status, 304);
  const stale = await httpRequest(port, '/styles.css', { headers: { 'if-modified-since': new Date(0).toUTCString() } });
  assert.equal(stale.status, 200);
  assert.ok(stale.body.length > 0);
});

test('可压缩资源按 Accept-Encoding 返回 gzip，内容一致', async t => {
  const { port } = await startServer(t);
  const plain = await httpRequest(port, '/app.js');
  assert.equal(plain.status, 200);
  const compressed = await httpRequest(port, '/app.js', { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(compressed.status, 200);
  assert.equal(compressed.headers['content-encoding'], 'gzip');
  assert.match(compressed.headers.vary || '', /Accept-Encoding/);
  assert.equal(gunzipSync(compressed.body).toString('utf8'), PUBLIC_FILES['app.js']);
  assert.ok(compressed.body.length < plain.body.length);
});

test('非白名单路径、脚本与 dotfile 不可读，非 GET/HEAD 返回 405', async t => {
  const { port } = await startServer(t);
  for (const path of ['/scripts/serve.mjs', '/.git/HEAD', '/src/data/.sync.lock', '/package.json', '/src/data/directory/notes.txt', '/src/data/directory/chunk-999.json']) {
    const response = await httpRequest(port, path);
    assert.equal(response.status, 404, path);
  }
  const post = await httpRequest(port, '/', { method: 'POST' });
  assert.equal(post.status, 405);
  const head = await httpRequest(port, '/', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  assert.ok(Number(head.headers['content-length']) > 0);
});

test('历史接口只读、禁止缓存及跨站访问，不开放原始日志和快照', async t => {
  const { root, port } = await startServer(t);
  const path = '/api/summary-history';
  const response = await httpRequest(port, path);
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body), { runs: [] });
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.headers['cross-origin-resource-policy'], 'same-origin');
  assert.equal((await httpRequest(port, path, { method: 'POST' })).status, 405);
  assert.equal((await httpRequest(port, path, { method: 'HEAD' })).body.length, 0);
  assert.equal((await httpRequest(port, path, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  const cache = '.scratch/readme-summaries/';
  mkdirSync(join(root, cache), { recursive: true });
  for (const file of ['backfill-state.json', 'backfill.jsonl']) {
    writeFileSync(join(root, cache, file), 'private-marker');
    assert.equal((await httpRequest(port, '/' + cache + file)).status, 404);
  }
  assert.deepEqual(JSON.parse((await httpRequest(port, path + '?changes=1')).body), { runs: [] });
});

test('分类历史按需提供仓库和可公开的原因，普通轮询不包含明细', async t => {
  const { root, port } = await startServer(t);
  const path = '/api/category-history';
  assert.deepEqual(JSON.parse((await httpRequest(port, path)).body), { runs: [] });
  const run = { at: '2026-12-27T06:55:00Z', planned: 2, attempted: 2, classified: 0, failed: 2, missing: 0, unclear: 0,
    items: [{ fullName: 'org/first', status: 'failed', reason: 'http_503', error: 'private-marker' },
      { fullName: 'org/second', status: 'failed', reason: 'private-marker' }] };
  const file = 'src/data/readme-category-runs.json';
  writeFileSync(join(root, file), JSON.stringify({ runs: [run] }));
  const response = await httpRequest(port, path);
  assert.equal(response.status, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.headers['cross-origin-resource-policy'], 'same-origin');
  const details = JSON.parse(response.body).runs[0].items;
  assert.equal(details[0].fullName, 'org/first');
  assert.match(details[0].reason, /HTTP 503/);
  assert.match(details[1].reason, /未记录具体原因/);
  assert.doesNotMatch(response.body.toString(), /private-marker/);
  const status = JSON.parse((await httpRequest(port, '/api/collection-status')).body);
  assert.equal(status.classification.lastBackfill.failed, 2);
  assert.equal(Object.hasOwn(status.classification.lastBackfill, 'items'), false);
  assert.equal((await httpRequest(port, path, { method: 'POST' })).status, 405);
  assert.equal((await httpRequest(port, path, { method: 'HEAD' })).body.length, 0);
  assert.equal((await httpRequest(port, path, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await httpRequest(port, '/' + file)).status, 404);
  assert.equal((await httpRequest(port, '/src/data/category-history.js')).status, 200);
  writeFileSync(join(root, file), 'private-marker');
  assert.equal((await httpRequest(port, path)).status, 503);
  assert.equal(JSON.parse((await httpRequest(port, '/api/collection-status')).body).classification.historyAvailable, false);
});

test('采集状态接口仅公开汇总字段，禁止缓存、跨站请求及直接读取任务文件', async t => {
  const { root, port } = await startServer(t);
  const dir = join(root, '.scratch/scheduled-sync');
  mkdirSync(dir, { recursive: true });
  const checkedAt = new Date().toISOString();
  const resetAt = hoursAgo(-1);
  const cutoff = new Date(Math.floor((Date.parse(checkedAt) + 28800000) / 86400000) * 86400000 - 28800000).toISOString();
  writeFileSync(join(dir, 'daily-state.json'), JSON.stringify({
    target: WINDOW_END, windowEnd: WINDOW_END, checkedAt, available: 120, pending: 30, cooldownPending: 4,
    metadata: { cutoff, total: 120, totalPending: 46, available: 33, pending: 9, debug: 'private-marker-meta' },
    pendingRepositories: [{ fullName: 'private-marker/repo' }], lastRun: { error: 'private-marker-error' },
    quota: { remaining: 4250, limit: 5000, resetAt, observedAt: checkedAt, detail: 'private-marker-quota' },
  }));
  writeFileSync(join(dir, 'task-registration.json'), JSON.stringify({
    Daily: true, State: 'Ready', Times: ['08:05', '09:10'], User: 'private-marker-user',
  }));
  writeFileSync(join(root, 'src/data/.sync.lock'), JSON.stringify({ owner: 'private-marker-owner' }));
  const path = '/api/collection-status';
  const response = await httpRequest(port, path);
  assert.equal(response.status, 200);
  assert.match(response.headers['content-type'], /application\/json/);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.headers['cross-origin-resource-policy'], 'same-origin');
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  const body = response.body.toString('utf8');
  assert.doesNotMatch(body, /private-marker/);
  const status = JSON.parse(body);
  assert.deepEqual(Object.keys(status).sort(), [
    'schemaVersion', 'asOf', 'target', 'state', 'available', 'completed', 'pending',
    'cooldown', 'checkedAt', 'publishedAt', 'metadata', 'quota', 'next', 'summary', 'classification',
  ].sort());
  assert.deepEqual(status.metadata, { cutoff, available: 120, completed: 74, pending: 46, priorityRequired: 33, priorityPending: 9 });
  assert.equal(status.schemaVersion, 1);
  assert.deepEqual(status.classification.coverage, { total: 2, covered: 2, missing: 0, byReadme: 0 });
  assert.deepEqual(Object.keys(status.summary).sort(), ['day', 'resetAt', 'backfillMode', 'usage', 'coverage', 'focus', 'groups', 'lastBackfill'].sort());
  assert.deepEqual(status.summary.usage, { limit: 100, used: 0, remaining: 100, onDemand: 0, backfill: 0, classification: 0, unknown: 0 });
  assert.deepEqual(status.summary.coverage, { total: 2, covered: 0, missing: 2 });
  assert.deepEqual(status.summary.focus, { total: 2, covered: 0, missing: 2 });
  assert.deepEqual(status.summary.groups.ecommerce, { total: 1, covered: 0, missing: 1 });
  assert.deepEqual(status.summary.groups.livecommerce, { total: 0, covered: 0, missing: 0 });
  assert.equal(status.summary.lastBackfill, null);
  assert.equal(status.summary.backfillMode, null);
  assert.ok(Date.parse(status.summary.resetAt) > Date.parse(status.asOf));
  assert.equal(status.state, 'waiting');
  assert.equal(status.completed, 90);
  assert.equal(status.cooldown, 4);
  assert.deepEqual(status.quota, { remaining: 4250, limit: 5000, resetAt, observedAt: checkedAt, source: 'cached' });
  assert.deepEqual(Object.keys(status.next).sort(), ['at', 'kind']);
  assert.equal(status.next.kind, 'regular');
  assert.ok(Date.parse(status.next.at) > Date.parse(checkedAt));

  const head = await httpRequest(port, path, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  assert.equal((await httpRequest(port, path, { method: 'POST' })).status, 405);
  assert.equal((await httpRequest(port, path, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  for (const file of ['/.scratch/scheduled-sync/daily-state.json', '/.scratch/scheduled-sync/task-registration.json',
    '/src/data/.sync.lock', '/scripts/collection-status.mjs']) {
    assert.equal((await httpRequest(port, file)).status, 404, file);
  }
});

test('摘要接口拒绝跨站、缺少请求头及目录外仓库，缓存和开关不对外开放', async t => {
  const { port } = await startServer(t);
  const path = '/api/readme-summary?repo=owner%2Fstar';
  const headers = { 'X-Pulse-Summary': '1' };
  assert.equal((await httpRequest(port, path)).status, 403);
  assert.equal((await httpRequest(port, path, { headers: { ...headers, 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await httpRequest(port, '/api/readme-summary?repo=invalid', { headers })).status, 400);
  assert.equal((await httpRequest(port, '/api/readme-summary?repo=other%2Frepo', { headers })).status, 404);
  assert.equal((await httpRequest(port, '/.scratch/readme-summaries/windows-user.enabled')).status, 404);
});

test('目录分页 API：排序、筛选与参数校验', async t => {
  const { port } = await startServer(t);
  const first = await httpRequest(port, '/api/directory?page=1&pageSize=1');
  assert.equal(first.status, 200);
  const body = JSON.parse(first.body.toString('utf8'));
  assert.equal(Object.hasOwn(body, 'sort'), false);
  assert.equal(body.total, 2);
  assert.equal(body.pages, 2);
  assert.equal(body.projects.length, 1);
  assert.equal(body.projects[0].fullName, 'owner/ai', '与页面一致：周新增优先');
  const second = JSON.parse((await httpRequest(port, '/api/directory?page=2&pageSize=1')).body.toString('utf8'));
  assert.equal(second.projects[0].fullName, 'owner/star');
  const ai = JSON.parse((await httpRequest(port, '/api/directory?category=ai')).body.toString('utf8'));
  assert.equal(ai.total, 1);
  assert.equal(ai.projects[0].category, 'ai');
  const search = JSON.parse((await httpRequest(port, '/api/directory?query=star')).body.toString('utf8'));
  assert.equal(search.total, 1);
  assert.equal((await httpRequest(port, '/api/directory?pageSize=0')).status, 400);
  assert.equal((await httpRequest(port, '/api/directory?page=abc')).status, 400);
});

test('目录分页 API：最近 24 小时按推送时间和工程名排序，先筛选后分页', async t => {
  const { root, port } = await startServer(t);
  const tied = hoursAgo(2);
  const row = (name, pushedAt, category = 'ai') => ({ fullName: 'owner/' + name, name, pushedAt, category, availability: 'available' });
  const projects = [
    row('focus-z', tied), row('focus-a', tied.replace('Z', '+00:00')),
    row('edge', hoursAgo(23.99)), row('focus-web', hoursAgo(0), 'web'),
    row('focus-old', hoursAgo(24.01)), row('future', hoursAgo(-1)), row('invalid', 'bad-date'),
    row('missing'), row('empty', null),
  ];
  // 时间窗口随请求时钟滚动，不以旧目录的发布时间为准。
  writeFileSync(join(root, 'src/data/directory.json'), JSON.stringify({ generatedAt: hoursAgo(48), projects }));
  const page = async query => {
    const response = await httpRequest(port, '/api/directory?sort=recent&' + query);
    assert.equal(response.status, 200);
    const data = JSON.parse(response.body);
    assert.equal(data.sort, 'recent');
    return data;
  };
  const first = await page('pageSize=2');
  assert.deepEqual([first.total, first.pages, first.page, first.pageSize], [4, 2, 1, 2]);
  assert.deepEqual(first.projects.map(p => p.name), ['focus-web', 'focus-a']);
  const second = await page('page=2&pageSize=2');
  assert.deepEqual(second.projects.map(p => p.name), ['focus-z', 'edge']);
  const filtered = await page('category=ai&query=FOCUS&pageSize=1&page=99');
  assert.deepEqual([filtered.total, filtered.pages, filtered.page], [2, 2, 2]);
  assert.deepEqual(filtered.projects.map(p => p.name), ['focus-z']);
  const empty = await page('query=future');
  assert.deepEqual([empty.total, empty.pages, empty.projects], [0, 1, []]);
  assert.equal((await httpRequest(port, '/api/directory?sort=recent&pageSize=101')).status, 400);
  const normal = JSON.parse((await httpRequest(port, '/api/directory')).body);
  assert.equal(normal.total, projects.length);
  assert.equal(Object.hasOwn(normal, 'sort'), false);
});

test('每日更新按北京时间自然日分页，合并同一天推送，保留不同日期的同一工程', async t => {
  const { root, port } = await startServer(t);
  const now = Date.now();
  const iso = value => new Date(value).toISOString();
  const date = daysAgo => iso(now + 8 * 3600000 - daysAgo * 86400000).slice(0, 10);
  const start = Date.parse(date(1) + 'T00:00:00+08:00');
  const project = (name, pushedAt, extra) => ({
    fullName: 'owner/' + name, name, pushedAt: iso(pushedAt), fetchedAt: iso(now), availability: 'available', category: 'ai', ...extra,
  });
  const projects = [
    project('twice', now, { pushHistory: [iso(start + 11000), iso(start + 5000), iso(start - 1)] }),
    project('first', start, { category: 'web' }), project('last', start + 86400000 - 1),
    project('today', start + 86400000), project('not-yet', now + 3600000),
    project('unverified', start + 2000, { fetchedAt: null }), project('other', start + 2000, { availability: 'unavailable' }),
  ];
  writeFileSync(join(root, 'src/data/directory.json'), JSON.stringify({ projects }));
  const daily = async (day, query = '') => {
    const result = await httpRequest(port, '/api/directory?sort=recent&date=' + day + query);
    assert.equal(result.status, 200);
    const payload = JSON.parse(result.body);
    assert.equal(payload.date, day);
    return payload;
  };
  const yesterday = await daily(date(1));
  assert.deepEqual(yesterday.projects.map(p => p.name), ['last', 'twice', 'first']);
  assert.equal(yesterday.projects[1].pushedAt, iso(now));
  assert.equal(yesterday.projects[1].activityPushedAt, iso(start + 11000));
  const page = await daily(date(1), '&category=ai&page=2&pageSize=1');
  assert.equal(page.total, 2);
  assert.equal(page.projects[0].name, 'twice');
  assert.equal((await daily(date(1), '&query=first')).total, 1);
  assert.deepEqual((await daily(date(0))).projects.map(p => p.name).sort(), ['today', 'twice']);
  assert.equal((await daily(date(2))).projects[0].name, 'twice');
  assert.equal((await daily(date(6))).total, 0);
  for (const invalid of [date(7), date(-1), '2026-02-30', '', 'today']) {
    assert.equal((await httpRequest(port, '/api/directory?sort=recent&date=' + invalid)).status, 400);
  }
});

test('榜单 API：返回与页面同源的筛选榜单与业务面板', async t => {
  const { port } = await startServer(t);
  const response = await httpRequest(port, '/api/boards');
  assert.equal(response.status, 200);
  assert.equal(response.headers['cache-control'], 'no-cache');
  const body = JSON.parse(response.body.toString('utf8'));
  assert.equal(body.schemaVersion, 1);
  assert.equal(body.windowEnd, WINDOW_END);
  assert.equal(body.surgeBoards.length, 2, '7 日与 30 日两个飙升榜');
  assert.equal(body.newGrowthBoards.length, 3, '3/7/30 日三个新建榜');
  assert.equal(body.yearlyTop30.length, 4);
  assert.equal(body.opportunity.length, 2);
  const week = body.surgeBoards.find(board => board.days === 7);
  assert.deepEqual(week.projects.map(project => project.fullName), ['owner/ai', 'owner/star'], '与页面一致：周新增优先');
  assert.equal(week.coverage.candidates, 2);
  assert.equal(week.coverage.eligible, 2);
  assert.ok(!('rank' in week.projects[0]), '与 precomputed.json 一样裁掉 rank');
  const threeDay = body.newGrowthBoards.find(board => board.days === 3);
  assert.deepEqual(threeDay.projects.map(project => project.fullName), ['owner/ai', 'owner/star']);
  assert.ok(threeDay.windowStart);
  assert.equal(body.opportunity[0].fullName, 'owner/ai', '商机分从高到低');
  const business = body.business.find(panel => panel.id === 'ecommerce');
  assert.equal(business.count, 1);
  assert.equal(business.filteredCount, 1);
  assert.deepEqual(business.projects.map(project => project.fullName), ['owner/star']);
  assert.match(business.windowLabel, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(business.maintenanceLabel, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(body.yearlyTop30.reduce((sum, group) => sum + group.projects.length, 0), 2);
  const ai = JSON.parse((await httpRequest(port, '/api/boards?category=ai')).body.toString('utf8'));
  assert.deepEqual(ai.surgeBoards.find(board => board.days === 7).projects.map(project => project.fullName), ['owner/ai']);
  assert.equal(ai.business.find(panel => panel.id === 'ecommerce').count, 1, '业务面板与页面一致：忽略领域筛选');
  const search = JSON.parse((await httpRequest(port, '/api/boards?query=star')).body.toString('utf8'));
  assert.deepEqual(search.surgeBoards.find(board => board.days === 7).projects.map(project => project.fullName), ['owner/star']);
  assert.equal(search.opportunity.length, 1);
  assert.equal(search.business.find(panel => panel.id === 'ecommerce').filteredCount, 1, '业务面板跟随搜索词');
});

test('榜单 API：参数校验与目录缺失', async t => {
  const { root, port } = await startServer(t);
  assert.equal((await httpRequest(port, '/api/boards?category=unknown')).status, 400);
  assert.equal((await httpRequest(port, '/src/data/classification.js')).status, 200);
  for (const category of ['gaming', 'systems', 'media', 'finance']) {
    assert.equal((await httpRequest(port, `/api/boards?category=${category}`)).status, 200);
  }
  assert.equal((await httpRequest(port, `/api/boards?query=${'x'.repeat(201)}`)).status, 400);
  assert.equal((await httpRequest(port, '/api/boards?category=all')).status, 200);
  rmSync(join(root, 'src/data/directory.json'));
  assert.equal((await httpRequest(port, '/api/boards')).status, 404);
});

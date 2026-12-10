import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { request } from 'node:http';
import { gunzipSync } from 'node:zlib';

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
  'src/data/directory.json': JSON.stringify({ schemaVersion: 1, generatedAt: new Date().toISOString(), windowEnd: null, projects: [
    { fullName: 'owner/star', name: 'star', stars: 50, availability: 'available', category: 'web', weekAdded: 3, activityWindowEnd: '2026-12-10T00:00:00.000Z' },
    { fullName: 'owner/ai', name: 'ai', stars: 10, availability: 'available', category: 'ai', weekAdded: 9, activityWindowEnd: '2026-12-10T00:00:00.000Z' },
  ] }),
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
  mkdirSync(join(root, 'src/data'), { recursive: true });
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  writeFileSync(join(root, 'scripts/serve.mjs'), readFileSync(new URL('../scripts/serve.mjs', import.meta.url)));
  for (const [file, content] of Object.entries(PUBLIC_FILES)) writeFileSync(join(root, file), content);
  for (const file of readdirSync(new URL('../src/data', import.meta.url))) {
    if (file.endsWith('.js')) writeFileSync(join(root, 'src/data', file), readFileSync(new URL('../src/data/' + file, import.meta.url)));
  }
  child = spawn(process.execPath, ['scripts/serve.mjs'], {
    cwd: root,
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', GITHUB_PULSE_AUTOSYNC: '0' },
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
  for (const path of ['/scripts/serve.mjs', '/.git/HEAD', '/src/data/.sync.lock', '/package.json']) {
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

test('目录分页 API：排序、筛选与参数校验', async t => {
  const { port } = await startServer(t);
  const first = await httpRequest(port, '/api/directory?page=1&pageSize=1');
  assert.equal(first.status, 200);
  const body = JSON.parse(first.body.toString('utf8'));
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

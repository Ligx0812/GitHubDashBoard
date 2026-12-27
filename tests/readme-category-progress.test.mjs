import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createReadmeReader, fillReadmeCategories, runReadmeBackfill } from '../scripts/backfill-readme-categories.mjs';
import { DATA_FILES, SNAPSHOT_FILE } from '../src/data/pulse-store.mjs';
import { CATEGORY_VERSION } from '../src/data/github-data.js';

const start = Date.parse('2026-12-27T12:00:00Z');
const iso = (hours = 0, seconds = 0) => new Date(start + hours * 3600_000 + seconds * 1000).toISOString();
const snapshot = count => ({ projects: Array.from({ length: count }, (_, id) => ({
  githubId: id + 1, fullName: `demo/aurora-${id}`, name: `aurora-${id}`, stars: count - id,
  availability: 'available', createdAt: iso(-720), pushedAt: iso(-24), fetchedAt: iso(-1),
  category: 'uncategorized', categoryVersion: CATEGORY_VERSION,
})) });

function fixture(t, count) {
  const root = mkdtempSync(join(tmpdir(), 'readme-progress-'));
  t.after(() => {
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    rmSync(root, { recursive: true, force: true });
  });
  const data = join(root, 'src/data');
  mkdirSync(data, { recursive: true });
  const path = join(data, SNAPSHOT_FILE);
  for (const name of DATA_FILES) writeFileSync(join(data, name), name === SNAPSHOT_FILE ? JSON.stringify(snapshot(count)) : '{}');
  const live = [], finished = [];
  let closed = 0;
  const recorder = {
    progress(value) { live.push(value); },
    finish(value) { finished.push({ value, saved: JSON.parse(readFileSync(path, 'utf8')) }); },
    close() { closed++; },
  };
  const run = options => runReadmeBackfill({ root, recorder, now: () => start, pauseMs: 0, ...options });
  return { run, path, live, finished, closed: () => closed };
}

test('首次请求前和每个工程完成后报送计数，只在快照写回后汇总本批明细', async t => {
  const job = fixture(t, 5);
  let clock = start;
  const report = await job.run({
    limit: 4, now: () => clock,
    readme(_, project) {
      assert.equal(job.live.length, project.githubId);
      clock += 1000;
      if (project.githubId === 4) throw new DOMException('private details', 'TimeoutError');
      return ['A 2D game engine for multiplayer games.', '', 'Welcome to my project.'][project.githubId - 1];
    },
  });
  assert.deepEqual(report, { stage: 'readme-categories', eligible: 5, attempted: 4, classified: 1, missing: 1, unclear: 1, failed: 1 });
  const counts = (attempted, classified, missing, unclear, failed) =>
    ({ startedAt: iso(), planned: 4, attempted, classified, missing, unclear, failed });
  assert.deepEqual(job.live, [
    counts(0, 0, 0, 0, 0), counts(1, 1, 0, 0, 0), counts(2, 1, 1, 0, 0),
    counts(3, 1, 1, 1, 0), counts(4, 1, 1, 1, 1),
  ]);
  assert.equal(job.finished.length, 1);
  const { value, saved } = job.finished[0];
  assert.deepEqual(value, { ...job.live.at(-1), at: iso(0, 4), items: [
    { fullName: 'demo/aurora-0', status: 'classified', category: 'gaming' },
    { fullName: 'demo/aurora-1', status: 'missing', retryAt: iso(7 * 24, 2) },
    { fullName: 'demo/aurora-2', status: 'unclear', retryAt: iso(14 * 24, 3) },
    { fullName: 'demo/aurora-3', status: 'failed', reason: 'timeout', retryAt: iso(2, 4) },
  ] });
  assert.deepEqual(saved.projects.map(p => p.readmeCategory?.status), ['classified', 'missing', 'unclear', 'failed', undefined]);
  assert.equal(job.closed(), 1);
});

test('首选文档接口限流保留 HTTP 原因和退避时间，忙锁与后续空轮不覆盖历史', async t => {
  const job = fixture(t, 2);
  const readme = createReadmeReader({
    now: () => start, token: 'fixture',
    fetchImpl: async url => {
      if (url.startsWith('https://raw.githubusercontent.com/')) return new Response(null, { status: 404 });
      if (url.endsWith('/rate_limit')) return Response.json({ resources: { core: { limit: 5000, remaining: 4999, reset: start / 1000 + 60 } } });
      return new Response('private details', { status: 403, headers: { 'retry-after': '10800' } });
    },
  });
  const [first, busy] = await Promise.all([job.run({ readme }), job.run({ readme })]);
  assert.equal(first.attempted, 1);
  assert.equal(busy.skipped, 'busy');
  assert.equal(job.closed(), 1);
  assert.equal((await job.run({ readme })).attempted, 0);
  assert.equal(job.closed(), 2);
  assert.equal(job.live.length, 2);
  assert.deepEqual(job.finished.map(entry => entry.value), [{
    startedAt: iso(), at: iso(), planned: 2, attempted: 1, classified: 0, missing: 0, unclear: 0, failed: 1,
    deferredUntil: iso(3), items: [{ fullName: 'demo/aurora-0', status: 'failed', reason: 'http_403', retryAt: iso(2) }],
  }]);
});

test('失败原因只取受控状态码，不暴露异常、地址和响应正文', async () => {
  const http = (status, type) => () => new Response('private details', { status, headers: { 'content-type': type || 'text/plain' } });
  for (const [reason, fetchImpl] of [
    ['http_401', http(401)], ['http_429', http(429)], ['http_503', http(503, 'text/html')],
    ['http_4xx', http(422)], ['http_5xx', http(502)], ['invalid_document', http(200, 'text/html')],
    ['network', () => { throw new TypeError('private details'); }],
    ['timeout', () => { throw new TypeError('private details', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }); }],
    ['read_error', () => { throw Object.assign(new Error('private details'), { status: 'private details' }); }],
  ]) {
    const items = [];
    const report = await fillReadmeCategories(snapshot(1), {
      now: () => start, readme: createReadmeReader({ token: '', fetchImpl }),
      onProgress(_, item) { if (item) items.push(item); },
    });
    assert.equal(report.failed, 1, reason);
    assert.deepEqual(items, [{ fullName: 'demo/aurora-0', status: 'failed', reason, retryAt: iso(2) }]);
  }
});

test('无候选、未开始或写回失败时不发布完成历史，仍关闭记录并释放锁', async t => {
  const empty = fixture(t, 0);
  const readme = () => '';
  await empty.run({ readme });
  assert.deepEqual([empty.live, empty.finished, empty.closed()], [[], [], 1]);
  const job = fixture(t, 1);
  await job.run({ readme, maxRuntimeMs: 0 });
  assert.deepEqual([job.live, job.finished, job.closed()], [[], [], 1]);
  // 用同名临时目录模拟快照无法写入，旧文件仍然可读。
  mkdirSync(`${job.path}.${process.pid}.tmp`);
  await assert.rejects(job.run({ readme }));
  assert.equal(job.live.at(-1).attempted, 1);
  assert.deepEqual(job.finished, []);
  assert.equal(job.closed(), 2);
  assert.deepEqual(JSON.parse(readFileSync(job.path, 'utf8')), snapshot(1));
  assert.equal(existsSync(join(dirname(job.path), '.sync.lock')), false);
});

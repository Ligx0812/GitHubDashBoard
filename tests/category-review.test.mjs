import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CATEGORY_VERSION, README_CATEGORY_VERSION, needsCategoryReview, fetchPublicReadme } from '../src/data/github-data.js';
import { reviewCategoryBatch, summaryReserve, documentFor } from '../scripts/category-review.mjs';
import { readCategoryHistory } from '../scripts/category-runs.mjs';
import { cacheCategoryDocument } from '../scripts/category-documents.mjs';
import { fillReadmeCategories } from '../scripts/backfill-readme-categories.mjs';
import { localDay } from '../scripts/deepseek-summary.mjs';
import { projectId } from '../scripts/readme-service.mjs';

const at = (hour, minute = 0) => new Date(2026, 11, 27, hour, minute).getTime();
const prose = 'An interactive game system for creating adventures and quests.';
function row(i) {
  const identity = { githubId: 50 + i, createdAt: '2026-10-10T00:00:00Z', pushedAt: '2026-12-26T00:00:00Z' };
  return { ...identity, availability: 'available', fetchedAt: '2026-12-27T02:00:00Z',
    name: 'r' + i, fullName: 'org/r' + i, stars: 300 - i, category: 'uncategorized', categoryVersion: CATEGORY_VERSION,
    categoryTags: [], readmeCategory: { version: README_CATEGORY_VERSION, ...identity, status: 'unclear',
      checkedAt: '2026-12-27T08:00:00Z', retryAt: '2027-01-10T08:00:00Z' } };
}

function fixture(t, n = 1) {
  const root = mkdtempSync(join(tmpdir(), 'pulse-category-review-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const data = join(root, 'src/data');
  mkdirSync(data, { recursive: true });
  for (const file of ['star-history.json', 'star-activity.json']) writeFileSync(join(data, file), '{}');
  const snapshot = join(data, 'github-snapshot.json');
  const save = projects => writeFileSync(snapshot, JSON.stringify({ projects }));
  const read = () => JSON.parse(readFileSync(snapshot)).projects;
  const projects = Array.from({ length: n }, (_, i) => row(i));
  save(projects);
  const args = {
    root, cacheDir: join(root, 'cache'), day: localDay(new Date(at(18))), now: () => at(18),
    directory: { projects: projects.map(p => ({ ...p, categoryReviewPending: true })) },
    isCurrent: () => true, focusMissing: () => 0, getKey: () => 'mock', document: () => prose,
    generate: () => ({ category: 'gaming' }), publish: () => {},
  };
  return { root, data, save, read, args, run: overrides => reviewCategoryBatch({ ...args, ...overrides }) };
}

test('每天重置后先留给摘要，按时间释放，最后一段仍保护重点缺口和未知额度', async t => {
  assert.equal(summaryReserve(at(0), 0), 100);
  assert.equal(summaryReserve(at(12), 0), 50);
  assert.equal(summaryReserve(at(18), 2), 27);
  assert.equal(summaryReserve(at(23, 45), 2), 2);
  assert.equal(summaryReserve(at(23, 59), null), 100);
  const { run, root } = fixture(t);
  let requests = 0;
  const generate = () => { requests++; return { category: 'gaming' }; };
  for (const patch of [{ focusMissing: () => 75 }, { getKey: () => '' }, { now: () => at(0) },
    { isCurrent: () => false }, { day: '2026-12-28' }]) await run({ ...patch, generate });
  assert.equal(requests, 0);
  assert.deepEqual(await readCategoryHistory(root), []);
});

test('只复核有效且规则依据不足的工程，低置信度留空，推送后复用相同 README 的结果', async t => {
  const { root, run, read, save, args } = fixture(t, 3);
  let requests = 0;
  args.directory.projects.push({ ...row(4), categoryReviewPending: false },
    { ...row(5), categoryReviewPending: true, categoryOverride: 'gaming' },
    { ...row(6), categoryReviewPending: true, category: 'data' });
  const generate = ({ fullName, reserveSlots, expectedDay }) => {
    requests++;
    assert.equal(reserveSlots, 25);
    assert.equal(expectedDay, args.day);
    return { category: fullName === 'org/r0' ? 'gaming' : 'uncategorized' };
  };
  const document = (_, p) => p.name === 'r2' ? '# r2' : prose;
  const first = await run({ generate, document });
  assert.equal(first.classified, 1);
  assert.equal(first.unclear, 2);
  assert.equal(requests, 2);
  const rows = read();
  assert.equal(rows[0].readmeCategory.category, 'gaming');
  assert.ok(rows.every(p => !needsCategoryReview(p)));
  assert.equal((await fillReadmeCategories({ projects: rows }, {
    now: () => at(18) + 20 * 86400000, readme: () => assert.fail('已复核的版本不能重复请求'),
  })).attempted, 0);
  const [history] = await readCategoryHistory(root);
  assert.equal(history.engine, 'deepseek');
  assert.match(history.items[1].reason, /仍缺少/);
  assert.match(history.items[2].reason, /未使用模型额度/);
  const next = row(0);
  next.pushedAt = next.readmeCategory.pushedAt = '2026-12-27T08:05:00Z';
  save([next]);
  const directory = { projects: [{ ...next, categoryReviewPending: true }] };
  assert.equal((await run({ directory, generate })).classified, 1);
  assert.equal(requests, 2);
  assert.equal((await run({ directory, generate, document: () => prose + ' New content.' })).attempted, 0);
  assert.equal(read()[0].readmeCategory.category, 'gaming');
});

test('单批至多八项，按需摘要到来时暂停并只提交已经处理的工程', async t => {
  const batch = fixture(t, 12);
  const initial = await batch.run();
  assert.equal(initial.planned, 8);
  assert.equal(initial.attempted, 8);
  assert.equal(batch.read().filter(needsCategoryReview).length, 4);
  const interrupted = fixture(t, 6);
  let count = 0;
  const result = await interrupted.run({ getKey: () => ++count === 1 ? 'mock' : '' });
  assert.equal(result.attempted, 1);
  assert.equal(result.classified, 1);
  assert.equal(interrupted.read().filter(needsCategoryReview).length, 5);
});

test('模型调用不占采集锁，遇到采集争用先缓存，锁释放后合并且不重复扣额', async t => {
  const { data, run, read } = fixture(t);
  const lock = join(data, '.sync.lock');
  let calls = 0;
  const generate = () => {
    calls++;
    assert.equal(existsSync(lock), false);
    writeFileSync(lock, JSON.stringify({ pid: process.pid, owner: 'collector' }));
    return { category: 'gaming' };
  };
  assert.equal(await run({ generate }), null);
  assert.equal(read()[0].readmeCategory.status, 'unclear');
  rmSync(lock);
  assert.equal((await run({ generate })).classified, 1);
  assert.equal(calls, 1);
});

test('复核期间的新推送、人工分类或同名仓库更换身份均不会被覆盖', async t => {
  const { run, read, save, root } = fixture(t, 3);
  const result = await run({ generate: () => {
    const projects = read();
    projects[0].pushedAt = '2026-12-27T08:00:00Z';
    projects[1].categoryOverride = 'data';
    projects[2].githubId = 1005;
    save(projects);
    return { category: 'gaming' };
  } });
  assert.equal(result.attempted, 0);
  assert.ok(read().every(p => p.readmeCategory.status === 'unclear'));
  assert.equal(read()[1].categoryOverride, 'data');
  assert.deepEqual(await readCategoryHistory(root), []);
});

test('模型限流时立即停止并保留复核资格，历史仅展示可公开的原因', async t => {
  const { run, read, root } = fixture(t, 3);
  const result = await run({ generate: () => { throw Object.assign(new Error('sensitive'), { status: 429 }); } });
  assert.equal(result.failed, 1);
  assert.equal(result.attempted, 1);
  const [record] = await readCategoryHistory(root);
  assert.match(record.items[0].reason, /DeepSeek.*429/);
  assert.doesNotMatch(JSON.stringify(record), /sensitive/);
  assert.ok(read().every(needsCategoryReview));
});

test('仓库转私有后，不使用来源未知的缓存，不带令牌补查，也不请求模型', async t => {
  const { root, run, read } = fixture(t);
  const project = row(0);
  for (const folder of ['category-documents', 'category-review/readmes']) {
    const path = join(root, '.scratch', folder);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, projectId(project) + '.json'), JSON.stringify({ ...project, result: 'found', markdown: prose }));
  }
  const calls = [];
  let requests = 0;
  const result = await run({ document: undefined, fetchImpl: async (url, opts) => {
    const auth = new Headers(opts.headers).has('authorization');
    calls.push({ url, auth, credentials: opts.credentials });
    if (url.endsWith('/rate_limit')) return Response.json({ resources: { core: { limit: 60, remaining: 50, reset: at(19) / 1000 } } });
    return auth ? new Response(prose) : new Response(null, { status: 404 });
  }, generate: () => { requests++; return { category: 'gaming' }; } });
  assert.equal(result.missing, 1);
  assert.equal(requests, 0);
  assert.ok(calls.some(c => c.url.endsWith('/repos/org/r0/readme')));
  assert.ok(calls.every(c => !c.auth && c.credentials === 'omit'));
  assert.equal(read()[0].readmeCategory.status, 'missing');
});

test('只读取同仓库的相对 README 引用，禁止越级和外部链接', async t => {
  const { root } = fixture(t);
  await cacheCategoryDocument(root, row(0), './apps/manual/README.en.md');
  const calls = [];
  const fetchImpl = async url => { calls.push(url); return new Response(prose); };
  assert.equal(await documentFor(root, row(0), fetchImpl), prose);
  assert.equal(await documentFor(root, row(0), fetchImpl), prose);
  for (const rawPath of ['../README.md', 'https://example.org/README.md', '.env', '/README.md']) {
    await assert.rejects(fetchPublicReadme('org/r0', { rawOnly: true, rawPath, fetchImpl }), /无效 README/);
  }
  assert.deepEqual(calls, ['https://raw.githubusercontent.com/org/r0/HEAD/apps/manual/README.en.md']);
});

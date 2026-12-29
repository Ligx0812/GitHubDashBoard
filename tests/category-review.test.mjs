import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { openPulseStore } from '../src/data/pulse-store.mjs';
import { CATEGORY_VERSION, README_CATEGORY_VERSION, needsCategoryReview, fetchPublicReadme } from '../src/data/github-data.js';
import { reviewCategoryBatch, summaryReserve, documentFor } from '../scripts/category-review.mjs';
import { readCategoryHistory } from '../scripts/category-runs.mjs';
import { cacheCategoryDocument } from '../scripts/category-documents.mjs';
import { fillReadmeCategories, runReadmeBackfill } from '../scripts/backfill-readme-categories.mjs';
import { generateDeepSeekCategory, localDay, readDailyQuota } from '../scripts/deepseek-summary.mjs';
import { projectId } from '../scripts/readme-service.mjs';

const at = (hour, minute = 0) => new Date(2026, 11, 27, hour, minute).getTime();
const prose = 'An interactive game system for creating adventures and quests.';
let sqlite = true;
try { createRequire(import.meta.url)('node:sqlite'); } catch { sqlite = false; }
const sqliteOnly = { skip: sqlite ? false : '需要内置 node:sqlite' };
async function primaryFixture(t, n) {
  const previous = process.env.GITHUB_PULSE_STORE;
  let store;
  // Close SQLite before fixture() removes its temporary folder on Windows.
  t.after(() => {
    if (previous === undefined) delete process.env.GITHUB_PULSE_STORE;
    else process.env.GITHUB_PULSE_STORE = previous;
    store?.close();
  });
  const job = fixture(t, n);
  store = await openPulseStore({ root: job.root });
  process.env.GITHUB_PULSE_STORE = 'sqlite';
  return { ...job, store };
}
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

test('动态预留受放量速度和最低预留约束，入榜高峰增加保护，23:45 只保留真实缺口', () => {
  assert.equal(summaryReserve(at(0), 0, 0), 100);
  assert.equal(summaryReserve(at(6), 0, 0), 63);
  assert.equal(summaryReserve(at(12), 4, 3), 29);
  assert.equal(summaryReserve(at(18), 4, 0), 17);
  assert.equal(summaryReserve(at(18), 4, 38), 42);
  assert.equal(summaryReserve(at(18), 4, 200), 100);
  assert.equal(summaryReserve(at(18), 4, null), 29);
  assert.equal(summaryReserve(at(23, 44), 4, 38), 42);
  assert.equal(summaryReserve(at(23, 45), 4, 38), 4);
  assert.equal(summaryReserve(at(23, 45), null, 0), 100);
});

test('稳定低新增时提前复核，实际扣费仍为重点缺口和后续入榜留出名额', async t => {
  const { args, run } = fixture(t, 8);
  const dir = join(args.cacheDir, 'deepseek-quota', args.day);
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 65; i++) writeFileSync(join(dir, 'slot-' + i), 'onDemand');
  const options = {
    now: () => at(12), focusMissing: () => 6,
    generate: input => generateDeepSeekCategory({ ...input, fetchImpl: async () => {
      const content = JSON.stringify({ category: 'gaming', confidence: 0.95, evidence: prose });
      return Response.json({ choices: [{ message: { content } }] });
    } }),
  };
  assert.equal(await run(options), undefined, '无历史时维持原预留');
  const rows = [25, 26].flatMap(day => [9, 15].map(hour => ({
    at: new Date(2026, 11, day, hour).toISOString(), status: 'complete', generated: 0, added: 1,
  })));
  writeFileSync(join(args.cacheDir, 'backfill.jsonl'), rows.map(r => JSON.stringify(r)).join('\n'));
  assert.equal((await run(options)).classified, 4);
  assert.equal((await readDailyQuota(args.cacheDir, args.day)).remaining, 31);
  assert.equal(await run(options), undefined, '再次调度不挤占预留');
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

test('规则补齐以主库为准，星史未初始化时也保留主库独有的工程、人工分类和元数据', sqliteOnly, async t => {
  const { root, read, save, store } = await primaryFixture(t);
  const latest = { ...row(0), stars: 9876 };
  delete latest.readmeCategory;
  save([{ ...latest, stars: 1 }, { ...row(1), readmeCategory: undefined }]);
  const extra = { ...row(2), category: 'data' };
  const manual = { ...row(1), categoryOverride: 'ai' };
  store.saveSnapshot({ marker: 'db', projects: [latest, manual, extra] });
  assert.equal(store.loadDatasets(), null);
  const calls = [];
  const report = await runReadmeBackfill({ root, now: () => at(18), pauseMs: 0,
    readme: name => { calls.push(name); return 'A 2D game engine for multiplayer games.'; } });
  assert.equal(report.classified, 1);
  assert.deepEqual(calls, [latest.fullName]);
  const saved = store.loadSnapshot();
  assert.equal(saved.marker, 'db');
  assert.deepEqual(saved.projects, read());
  const [{ readmeCategory, ...unchanged }, ...other] = saved.projects;
  assert.equal(readmeCategory.category, 'gaming');
  assert.deepEqual(unchanged, latest);
  assert.deepEqual(other, [manual, extra]);
});

test('模型复核完成后在锁内重读主库，跳过新推送和换库的答复，保留同时更新的工程和星史', sqliteOnly, async t => {
  const { run, read, store } = await primaryFixture(t, 3);
  const history = { 'org/r0': { '2026-12-26': 9999 } };
  const activity = { repositories: { 'org/r0': { weeks: [] } } };
  store.saveSnapshot({ projects: read() });
  store.saveHistory(history);
  store.saveActivity(activity);
  const rows = [{ ...row(0), stars: 9999 }, { ...row(1), pushedAt: '2026-12-27T07:00:00Z' },
    { ...row(2), githubId: 8000 }, row(3)];
  const report = await run({ generate: () => {
    store.saveSnapshot({ marker: 'latest', projects: rows });
    return { category: 'gaming' };
  } });
  assert.equal(report.classified, 1);
  const saved = read();
  assert.equal(saved[0].stars, 9999);
  assert.equal(saved[0].readmeCategory.category, 'gaming');
  assert.deepEqual(saved.slice(1), rows.slice(1));
  assert.deepEqual(store.loadDatasets(), { snapshot: { marker: 'latest', projects: saved }, history, activity });
});

test('主库快照损坏时停止补齐并释放锁，不以旧 JSON 回灌', sqliteOnly, async t => {
  const { root, data, read, store } = await primaryFixture(t);
  store.saveSnapshot({ projects: [row(0), row(1)] });
  store.transaction(db => db.exec("UPDATE projects SET data = 'invalid' WHERE seq = 0"));
  await assert.rejects(runReadmeBackfill({ root, readme: () => assert.fail('cannot fetch') }), SyntaxError);
  assert.deepEqual(read(), [row(0)]);
  assert.equal(store.stats().projects, 2);
  assert.equal(existsSync(join(data, '.sync.lock')), false);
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

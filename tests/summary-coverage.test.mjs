import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createSummaryCoverage } from '../scripts/summary-coverage.mjs';
import { summaryTargets } from '../scripts/summary-priority.mjs';
import { createSummaryService, projectId } from '../scripts/readme-service.mjs';
import { EXCLUDED_REPOSITORIES } from '../src/data/repository-exclusions.js';

const repo = name => ({ fullName: 'demo/' + name, availability: 'available', createdAt: '2026-01-01', pushedAt: '2026-12-20' });

async function fixture(t) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'pulse-summary-coverage-'));
  t.after(async () => {
    assert.equal(dirname(resolve(dir)), resolve(tmpdir()));
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const path = project => join(dir, projectId(project) + '.json');
  async function save(project, purpose = '中文', source = 'extract') {
    const record = { fullName: project.fullName, expiresAt: 1, pushedAt: '2026-01-02',
      summary: { purpose, source, features: ['中文功能'], scenarios: ['中文场景'] } };
    await fs.writeFile(path(project), JSON.stringify(record));
  }
  return { dir, path, save };
}

test('全目录按可用仓库去重，过期和推送待复核的中文用途均计入', async t => {
  const { dir, save, path } = await fixture(t);
  const [model, reviewed, extract, empty, english, recreated, broken, missing] =
    ['model', 'reviewed', 'extract', 'empty', 'english', 'again', 'broken', 'missing'].map(repo);
  await save(model, '离线搜索', 'deepseek');
  await save(reviewed, '生成目录', 'reviewed');
  await save(extract);
  await save(empty, '', 'empty');
  await save(english, 'An English description');
  await save({ ...recreated, createdAt: '2025-01-01' });
  await fs.writeFile(path(broken), '{"summary":');
  const projects = [model, reviewed, extract, empty, english, recreated, broken, missing,
    repo('MODEL'), { ...repo('retired'), availability: 'unavailable' },
    { ...repo('unknown'), availability: 'unverified' }, { ...repo('excluded'), githubId: EXCLUDED_REPOSITORIES[0].githubId }];
  const coverage = createSummaryCoverage(dir);
  assert.deepEqual(await coverage({ projects }), { total: 8, covered: 3, missing: 5 });
  assert.deepEqual(await coverage({ projects: [] }), { total: 0, covered: 0, missing: 0 });
});

test('四板块分开计数，跨期去重并共用一次并集扫描，缓存变动同步反映到每个所在板块', async t => {
  const { dir, path, save } = await fixture(t);
  const windowEnd = '2026-12-21T00:00:00Z';
  const recent = { createdAt: '2026-12-20', activityWindowEnd: windowEnd };
  const shared = { ...repo('shared'), ...recent, weekAdded: 20, monthAdded: 25, threeDayAdded: 5,
    businessTags: ['ecommerce', 'livecommerce'] };
  const surge = { ...repo('surge'), activityWindowEnd: windowEnd, weekAdded: 10 };
  const rookie = { ...repo('rookie'), ...recent, threeDayAdded: 2 };
  const shop = { ...repo('shop'), businessTags: ['ecommerce'] };
  const target = summaryTargets({ windowEnd, projects: [shared, surge, rookie, shop] });
  await save(shared, 'English only');
  await save(surge);
  await save(shop);
  let scans = 0, reads = 0;
  const coverage = createSummaryCoverage(dir, {
    ...fs,
    readdir(...args) { scans++; return fs.readdir(...args); },
    readFile(...args) { reads++; return fs.readFile(...args); },
  });
  const [plain, first] = await Promise.all([coverage({ projects: target.projects }), coverage(target)]);
  assert.deepEqual(plain, { total: 4, covered: 2, missing: 2 });
  assert.deepEqual(first, { ...plain, groups: {
    surge: { total: 2, covered: 1, missing: 1 }, newGrowth: { total: 2, covered: 0, missing: 2 },
    ecommerce: { total: 2, covered: 1, missing: 1 }, livecommerce: { total: 1, covered: 0, missing: 1 },
  } });
  assert.equal(scans, 1);
  assert.equal(reads, 3);
  assert.deepEqual(await coverage(target), first);
  assert.equal(reads, 3);

  const tmp = path(shared) + '.tmp';
  await fs.writeFile(tmp, JSON.stringify({ summary: { purpose: '整理文档' } }));
  await fs.rename(tmp, path(shared));
  assert.deepEqual(await coverage(target), { total: 4, covered: 3, missing: 1, groups: {
    surge: { total: 2, covered: 2, missing: 0 }, newGrowth: { total: 2, covered: 1, missing: 1 },
    ecommerce: { total: 2, covered: 2, missing: 0 }, livecommerce: { total: 1, covered: 1, missing: 0 },
  } });
  assert.equal(reads, 4);
  await fs.unlink(path(shared));
  assert.deepEqual(await coverage(target), first);
  assert.equal(reads, 4);
});

test('无目标工程时四个板块都返回零计数，普通目录不附加板块字段', async t => {
  const { dir } = await fixture(t);
  const coverage = createSummaryCoverage(dir);
  const target = summaryTargets({ projects: [] });
  const zero = { total: 0, covered: 0, missing: 0 };
  assert.deepEqual(await coverage(target), { ...zero, groups: {
    surge: zero, newGrowth: zero, ecommerce: zero, livecommerce: zero,
  } });
  assert.deepEqual(await coverage({ projects: target.projects }), zero);
});

test('缓存目录尚未创建时全部缺失，实际摘要服务写入后按新目录和仓库身份重算', async t => {
  const { dir } = await fixture(t);
  const cacheDir = join(dir, 'summaries');
  const coverage = createSummaryCoverage(cacheDir);
  const project = repo('ReadMe');
  const directory = { projects: [project] };
  assert.deepEqual(await coverage(directory), { total: 1, covered: 0, missing: 1 });
  const summarize = createSummaryService({ cacheDir, readme: async () => '本地阅读工具。',
    extract: async () => ({ purpose: '本地阅读工具。', source: 'extract' }) });
  await summarize(project);
  assert.deepEqual(await coverage(directory), { total: 1, covered: 1, missing: 0 });
  project.createdAt = '2026-02-01';
  directory.projects.push(repo('new'));
  const [next, original] = await Promise.all([coverage(directory), coverage({ projects: [repo('readme')] })]);
  assert.deepEqual(next, { total: 2, covered: 0, missing: 2 });
  assert.deepEqual(original, { total: 1, covered: 1, missing: 0 });
});

test('多次请求合并且限制并发，只打开存在且已变化的当前摘要，识别同大小同时间的原子替换和删除', async t => {
  const { dir, path, save } = await fixture(t);
  const projects = Array.from({ length: 80 }, (_, i) => repo(String(i)));
  const directory = { projects };
  for (const project of projects.slice(0, 20)) await save(project);
  await save(repo('outside'));
  await fs.writeFile(path(projects[20]) + '.tmp', '{}');
  await fs.mkdir(path(projects[21]));
  const stamp = new Date('2026-01-01T00:00:00Z');
  await fs.utimes(path(projects[0]), stamp, stamp);
  let scans = 0, stats = 0, reads = 0, active = 0, peak = 0;
  const coverage = createSummaryCoverage(dir, {
    ...fs,
    readdir(...args) { scans++; return fs.readdir(...args); },
    stat(...args) { stats++; return fs.stat(...args); },
    async readFile(...args) {
      reads++;
      peak = Math.max(peak, ++active);
      try { return await fs.readFile(...args); } finally { active--; }
    },
  });
  const batch = await Promise.all(Array.from({ length: 12 }, () => coverage({ projects })));
  for (const result of batch) assert.deepEqual(result, { total: 80, covered: 20, missing: 60 });
  assert.equal(scans, 1);
  assert.equal(stats, 20);
  assert.equal(reads, 20);
  assert.ok(peak <= 8);
  assert.deepEqual(await coverage(directory), batch[0]);
  assert.equal(reads, 20);

  const old = path(projects[0]);
  const record = await fs.readFile(old, 'utf8');
  await fs.writeFile(old + '.tmp', record.replace('"中文"', '"abcdef"'));
  await fs.utimes(old + '.tmp', stamp, stamp);
  await fs.rename(old + '.tmp', old);
  await fs.unlink(path(projects[1]));
  await save(projects[20]);
  assert.deepEqual(await coverage(directory), { total: 80, covered: 19, missing: 61 });
  assert.equal(reads, 22);
});

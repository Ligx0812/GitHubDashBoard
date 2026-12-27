import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { calculateGrowth, buildTrendSeries } from '../src/data/history.js';
import {
  assembleSnapshot, selectProjects, licenseRisk, scoreOpportunity, projectFromGitHub,
  fetchGitHubProjects, fetchReadmeExcerpt, readmeExcerpt, loadDashboardData, translateProjects, translateWithProvider,
  classifyRepository, CATEGORY_VERSION,
} from '../src/data/github-data.js';

const NOW = Date.parse('2026-09-28T12:00:00Z');
const fixture = (fullName, extra = {}) => ({
  fullName, stars: 120, forks: 15, openIssues: 2, license: 'MIT', category: 'web', categoryVersion: CATEGORY_VERSION,
  fetchedAt: '2026-09-28T11:00:00Z', pushedAt: '2026-09-28T10:00:00Z',
  createdAt: '2026-09-25T00:00:00Z', contributors: null, ...extra,
});

test('README 摘录保留正文和链接文字，跳过徽章、目录、代码块和提示框', () => {
  const markdown = [
    '---', 'title: A very long repository title in the YAML front matter', '---',
    '# Tool', '[![Badge](https://example.org/status)](https://example.org/ci)', '',
    '<a href="x"><img alt="Project logo and download buttons"', '   src="badge.svg"></a>', '',
    '1. [Overview](#overview)', '2. [Installation guide](#install)', '',
    '> [!TIP]', '> This is a long tip that should not appear in the preview.', '',
    '```js', 'console.log("not part of the README preview");', '```', '',
    '## 介绍', '这款工具能把 **Markdown** 文件整理成[离线手册](guide.md)。', '',
    '可通过 `serve` 在本地预览文档。', '', '第三段不进入摘要，仅在阅读全文时可见。',
  ].join('\r\n');
  assert.equal(readmeExcerpt(markdown), '这款工具能把 Markdown 文件整理成离线手册。\n\n可通过 serve 在本地预览文档。');
  assert.equal(readmeExcerpt('# Demo\n\n~~~sh\nnever run or display this example code'), '');
  const sentence = '这个工具可以批量同步文档，保留原始目录结构。'.repeat(8);
  assert.equal(readmeExcerpt(sentence + '很长的正文'.repeat(100)), sentence);
});

test('预览只读取公开 README 开头，不传凭据，区分正文缺失与请求失败', async () => {
  const text = '用一条命令将多个数据源合并到一个表格中。';
  const fetchImpl = async (url, options) => {
    assert.equal(url, 'https://api.github.com/repos/demo/tool/readme');
    assert.deepEqual(options.headers, { Accept: 'application/vnd.github.raw+json' });
    assert.equal(options.credentials, 'omit');
    const bytes = new TextEncoder().encode(text + '\n\n<!--' + 'x'.repeat(33000) + '-->\n\n不会出现在预览中的后文。');
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(bytes.slice(0, 2));
      controller.enqueue(bytes.slice(2));
      controller.close();
    } }));
  };
  assert.equal(await fetchReadmeExcerpt('demo/tool', { fetchImpl }), text);
  await assert.rejects(fetchReadmeExcerpt('../tool', { fetchImpl }), /无效仓库/);
  const status = code => ({ fetchImpl: async () => new Response(null, { status: code }) });
  assert.equal(await fetchReadmeExcerpt('demo/tool', status(404)), '');
  await assert.rejects(fetchReadmeExcerpt('demo/tool', status(403)), /403/);
});

test('classification uses domain evidence instead of broad first-match keywords', () => {
  assert.equal(classifyRepository({
    fullName: 'storytold/photocraft', name: 'photocraft', language: 'Rust',
    description: 'An open-source photo editor written in pure Rust',
    topics: ['art', 'image-editing', 'photo-editing'],
  }), 'creative');
  assert.equal(classifyRepository({
    fullName: 'apple/container', name: 'container', language: 'Swift',
    description: 'A tool for creating and running Linux containers using lightweight virtual machines on a Mac',
    topics: [],
  }), 'infra');
  assert.equal(classifyRepository({
    fullName: 'deepseek-ai/DeepSeek-V3', name: 'DeepSeek-V3', language: 'Python',
    description: '', topics: [],
  }), 'ai');
  assert.equal(classifyRepository({
    fullName: 'krahets/hello-algo', name: 'hello-algo', language: 'Java',
    description: '动画图解的数据结构与算法教程，提供多种语言代码实现',
    topics: ['algorithm', 'data-structures', 'tutorial'],
  }), 'knowledge');
  assert.equal(classifyRepository({
    fullName: 'storytold/wordcraft', name: 'wordcraft', language: 'Rust',
    description: 'An open-source, clean-room reimplementation of Microsoft Word in pure Rust',
    topics: [],
  }), 'productivity');
  assert.notEqual(classifyRepository({
    fullName: 'ARahim3/DigUp', name: 'DigUp', language: 'Swift',
    description: "Search your Mac by what's in your files: photos, PDFs, recordings, videos and code. On-device, built on Google DeepMind's EmbeddingGemma 2.",
    topics: ['swift', 'macos', 'semantic-search'],
  }), 'mobile');
  assert.equal(classifyRepository({
    fullName: 'cdyforever/how-to-live-better', name: 'how-to-live-better', language: 'HTML',
    description: '《高性价比人生指南》全书 528 条的在线单页阅读版：手机可读、可搜索、零依赖、支持离线',
    topics: [],
  }), 'knowledge');
  assert.equal(classifyRepository({
    fullName: 'xai-org/grok-1', name: 'grok-1', language: 'Python',
    description: 'Grok open release', topics: [],
  }), 'ai');
});

test('assembly recalculates stale legacy categories', () => {
  const snapshot = assembleSnapshot([fixture('a/photo', {
    category: 'developer-tools', categoryVersion: 1, name: 'photocraft', language: 'Rust',
    description: 'An open-source photo editor written in pure Rust',
    topics: ['art', 'image-editing', 'photo-editing'],
  })], { now: NOW });
  assert.equal(snapshot.projects[0].category, 'creative');
});

test('secondary classification labels participate in search', () => {
  const snapshot = assembleSnapshot([fixture('morluto/rea', {
    category: 'mobile', categoryVersion: 1, name: 'rea', language: 'TypeScript',
    description: 'Reverse engineer anything with agents, from app behavior down to native binaries.',
    topics: ['agent-skills', 'ai-agents', 'binary-analysis', 'claude-code', 'cli', 'developer-tools', 'llm', 'mcp', 'reverse-engineering', 'static-analysis'],
  })], { now: NOW });
  assert.equal(selectProjects(snapshot, { query: '安全' })[0]?.fullName, 'morluto/rea');
});

test('growth requires exact UTC 1/7/30-day baselines, including negative net changes', () => {
  assert.deepEqual(calculateGrowth({ '2026-09-27': 110, '2026-09-21': 130, '2026-08-29': 70 }, 120, NOW),
    { todayStars: 10, weekStars: -10, monthStars: 50 });
  assert.deepEqual(calculateGrowth({ '2026-09-27': 110 }, 120, NOW),
    { todayStars: 10, weekStars: null, monthStars: null });
  assert.deepEqual(calculateGrowth({ '2026-09-21': 0 }, 0, NOW),
    { todayStars: null, weekStars: 0, monthStars: null });
  assert.deepEqual(calculateGrowth({ '2026-09-21': 20 }, null, NOW),
    { todayStars: null, weekStars: null, monthStars: null });
  // Beijing 00:30 still belongs to the previous UTC date.
  assert.equal(calculateGrowth({ '2026-09-20': 5 }, 8, '2026-09-28T00:30:00+08:00').weekStars, 3);
});

test('repeated same-day observations compare with yesterday instead of overwriting their baseline', () => {
  const history = { '2026-09-27': 100, '2026-09-28': 110 };
  assert.equal(calculateGrowth(history, 110, NOW).todayStars, 10);
  history['2026-09-28'] = 120;
  assert.equal(calculateGrowth(history, 120, NOW).todayStars, 20);
});

test('assembly ignores legacy growth, missing dates and stale endpoints', () => {
  const snapshot = assembleSnapshot([
    fixture('a/current', { todayStars: 999, weekStars: 999, monthStars: 999 }),
    fixture('a/stale', { fetchedAt: '2026-09-27T23:59:00Z' }),
    fixture('a/unknown', { fetchedAt: null, createdAt: null, pushedAt: null }),
    fixture('a/gone', { availability: 'unavailable' }),
  ], { now: NOW, history: Object.fromEntries(['current', 'stale', 'unknown', 'gone'].map((name) => [`a/${name}`, { '2026-09-21': 100 }])) });
  assert.equal(snapshot.projects[0].weekStars, 20);
  assert.equal(snapshot.projects[0].todayStars, null);
  assert.equal(snapshot.projects[1].weekStars, null);
  assert.equal(snapshot.projects[2].weekStars, null);
  assert.equal(snapshot.projects[2].ageDays, null);
  assert.equal(snapshot.projects[3].weekStars, null);
  assert.equal(snapshot.lastUpdated, null);
  assert.deepEqual(snapshot.coverage.growth, { today: 0, week: 1, month: 0 });
  assert.equal(snapshot.stats.projects, 2);
  assert.equal(snapshot.coverage.unverified, 1);
  assert.deepEqual(snapshot.weeklyNetTop10.map((project) => project.fullName), ['a/current']);
  assert.deepEqual(snapshot.monthlyNetTop30, []);
});

test('legacy candidates stay out of statistics and rankings until a real API observation promotes them', () => {
  const legacy = fixture('a/candidate', { fetchedAt: null, sampleDate: '2026-09-24', stars: 100000 });
  const snapshot = assembleSnapshot([legacy, fixture('a/verified')], { now: NOW });
  assert.equal(snapshot.coverage.registered, 2);
  assert.equal(snapshot.coverage.available, 1);
  assert.equal(snapshot.coverage.unverified, 1);
  assert.equal(snapshot.stats.totalStars, 120);
  assert.equal(snapshot.projects.find((project) => project.fullName === 'a/candidate').stars, 100000);
  assert.equal(selectProjects(snapshot)[0].fullName, 'a/verified');
  assert.equal(selectProjects(snapshot, { query: 'candidate', year: 2026 }).length, 0);
  const observed = projectFromGitHub({ full_name: 'a/candidate', stargazers_count: 1, private: false, created_at: '2026-09-25T00:00:00Z' }, '2026-09-28T11:00:00Z');
  const promoted = assembleSnapshot([observed, fixture('a/verified')], { now: NOW });
  assert.equal(promoted.coverage.available, 2);
  assert.equal(promoted.coverage.unverified, 0);
  assert.equal(selectProjects(promoted, { query: 'candidate' })[0].stars, 1);
  const explicitlyUnverified = assembleSnapshot([fixture('a/flagged', { availability: 'unverified' })], { now: NOW });
  assert.equal(explicitlyUnverified.stats.projects, 0);
});

test('daily updated means a known push during the preceding 24 hours', () => {
  const snapshot = assembleSnapshot([
    fixture('a/recent', { pushedAt: '2026-09-28T11:00:00Z' }),
    fixture('a/old', { pushedAt: '2026-09-27T11:59:59Z' }),
    fixture('a/unknown', { pushedAt: null }),
    fixture('a/future', { pushedAt: '2026-09-29T11:00:00Z' }),
  ], { now: NOW });
  assert.deepEqual(snapshot.dailyUpdated.map((project) => project.fullName), ['a/recent']);
  assert.equal(snapshot.stats.activeToday, 1);
  assert.equal(assembleSnapshot([fixture('a/no-push', { pushedAt: null })], { now: NOW }).stats.activeToday, null);
});

test('category/search/year filters run before top-N ranking and unknown dates stay out', () => {
  const projects = Array.from({ length: 20 }, (_, index) => fixture(`a/global-${index}`, { stars: 1000 + index, category: 'ai' }));
  projects.push(fixture('a/web-candidate', { stars: 2, description: 'rare widget' }));
  projects.push(fixture('a/no-date', { stars: 3000, createdAt: null }));
  const snapshot = assembleSnapshot(projects, { now: NOW });
  assert.equal(selectProjects(snapshot, { category: 'web', createdWithinDays: 7 })[0].fullName, 'a/web-candidate');
  assert.equal(selectProjects(snapshot, { query: 'rare', year: 2026 })[0].fullName, 'a/web-candidate');
  assert.equal(selectProjects(snapshot, { query: 'rare', year: 2025 }).length, 0);
  assert.equal(selectProjects(snapshot, { year: 2026, limit: Infinity }).length, 21);
});

test('weekly and monthly growth ranks have the correct metric and list sizes', () => {
  const projects = Array.from({ length: 35 }, (_, index) => fixture(`a/repo-${index}`, { stars: 1000 + index }));
  const history = Object.fromEntries(projects.map((project, index) => [project.fullName, { '2026-09-21': 1000, '2026-08-29': 1000 + 2 * index }]));
  const snapshot = assembleSnapshot(projects, { now: NOW, history });
  assert.equal(snapshot.weeklyNetTop10.length, 10);
  assert.equal(snapshot.weeklyNetTop10[0].fullName, 'a/repo-34');
  assert.equal(snapshot.monthlyNetTop30.length, 30);
  assert.equal(snapshot.monthlyNetTop30[0].fullName, 'a/repo-0');
  assert.equal(snapshot.monthlyNetTop30[29].monthStars, -29);
});

test('trend uses actual consecutive daily samples with explicit partial coverage', () => {
  const trend = buildTrendSeries([{ fullName: 'a/known' }, { fullName: 'a/missing' }], {
    'a/known': { '2026-09-26': 100, '2026-09-27': 98, '2026-09-28': 108 },
  }, NOW);
  assert.deepEqual(trend.values, [null, null, null, null, null, -2, 10]);
  assert.deepEqual(trend.coverage, [0, 0, 0, 0, 0, 1, 1]);
  assert.equal(trend.total, 2);
});

test('unknown licenses and incomplete inputs never get invented opportunity scores', () => {
  for (const license of [undefined, null, '', 'NOASSERTION', 'NONE', 'Custom-License']) assert.equal(licenseRisk(license), 'unknown');
  assert.equal(licenseRisk('MPL-2.0'), 'copyleft');
  assert.equal(licenseRisk('MIT'), 'permissive');
  assert.equal(licenseRisk('BUSL-1.1'), 'risky');
  assert.equal(scoreOpportunity(fixture('a/repo', { weekAdded: null }), NOW), null);
  assert.equal(scoreOpportunity(fixture('a/repo', { weekAdded: 10, license: 'NOASSERTION' }), NOW), null);
  const score = scoreOpportunity(fixture('a/repo', { weekAdded: 10 }), NOW);
  assert.ok(Number.isFinite(score) && score >= 0 && score <= 100);
});

test('API mapping retains original text, truthful dates, nulls and zero counts', () => {
  const project = projectFromGitHub({ full_name: 'a/example', name: 'example', description: '<img src=x>',
    stargazers_count: 0, forks_count: 0, created_at: '2018-06-12T13:49:36Z', updated_at: '2026-09-28T01:00:00Z', html_url: 'javascript:alert(1)' }, '2026-09-28T11:00:00Z');
  assert.equal(project.stars, 0);
  assert.equal(project.forks, 0);
  assert.equal(project.contributors, null);
  assert.equal(project.pushedAt, null);
  assert.equal(project.openIssues, null);
  assert.equal(project.weekStars, null);
  assert.equal(project.createdAt, '2018-06-12T13:49:36Z');
  assert.equal(project.description, '<img src=x>');
  assert.equal(project.htmlUrl, 'https://github.com/a/example');
});

test('API mapping retains the stable GitHub repository id', () => {
  const project = projectFromGitHub({ id: 12345, full_name: 'owner/renamed', private: false }, '2026-09-28T11:00:00Z');
  assert.equal(project.githubId, 12345);
});

test('assembly enforces the rolling scope before statistics and every ranking', () => {
  const rows = [fixture('a/expired', { createdAt: '2023-09-28T11:59:59Z', stars: 1000000 }),
    fixture('a/boundary', { createdAt: '2023-09-28T12:00:00Z' }), fixture('a/current'),
    fixture('a/unknown', { createdAt: null })];
  const snapshot = assembleSnapshot(rows, { now: NOW });
  assert.deepEqual(snapshot.projects.map(p => p.fullName), ['a/boundary', 'a/current', 'a/unknown']);
  assert.equal(snapshot.stats.projects, 3);
  assert.ok(!selectProjects(snapshot, { limit: Infinity }).some(p => p.fullName === 'a/expired'));
});

test('assembly deduplicates renamed GitHub identities and migrates both history sources', () => {
  const old = fixture('a/original', { githubId: 42, createdAt: '2025-01-01T00:00:00Z', fetchedAt: '2026-09-28T10:00:00Z' });
  const renamed = fixture('b/renamed', { githubId: 42, createdAt: '2025-01-01T00:00:00Z', fetchedAt: '2026-09-28T11:00:00Z' });
  const history = { 'a/original': { '2026-09-27': 100 } };
  const anchor = Date.parse('2026-09-27T00:00:00Z');
  const record = { source: 'github-star-history', fetchedAt: new Date(NOW).toISOString(),
    weeks: Array.from({ length: 6 }, (_, i) => ({ week: (anchor - i * 7 * 86400000) / 1000, days: Array(7).fill(1), total: 7 })) };
  const starActivity = { schemaVersion: 1, repositories: { 'a/original': record }, status: {} };
  const snapshot = assembleSnapshot([old, renamed], { now: NOW, history, starActivity });
  assert.equal(snapshot.projects.length, 1);
  assert.equal(snapshot.projects[0].fullName, 'b/renamed');
  assert.equal(snapshot.projects[0].todayStars, 20);
  assert.equal(snapshot.projects[0].weekAdded, 7);
  assert.deepEqual(snapshot.history['b/renamed'], { '2026-09-27': 100 });
  assert.equal(snapshot.history['a/original'], undefined);
  assert.ok(snapshot.starActivity.repositories['b/renamed']);
  assert.ok(history['a/original']);
  assert.ok(starActivity.repositories['a/original']);
});

test('Search fetch paginates a bounded sample, deduplicates, and declares truncation', async (t) => {
  const urls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    urls.push(String(url));
    const page = new URL(url).searchParams.get('page');
    return new Response(JSON.stringify({ total_count: 500, incomplete_results: false,
      items: Array.from({ length: 100 }, (_, index) => ({ full_name: `a/repo-${(Number(page) - 1) * 90 + index}`, stargazers_count: 1 })) }), { status: 200 });
  });
  const projects = await fetchGitHubProjects({ queries: ['stars:>0'], maxPages: 50 });
  assert.equal(urls.length, 2);
  assert.equal(projects.length, 190);
  assert.equal(projects.coverage.truncated, true);
  assert.equal(projects.coverage.queryCoverage[0].matched, 500);
  assert.equal(projects[0].contributors, null);
  assert.ok(projects[0].fetchedAt);
  assert.equal(new URL(urls[0]).searchParams.get('q'), 'stars:>0 is:public');
});

test('private/internal repositories never enter a public dashboard even with a token', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ total_count: 3, incomplete_results: false,
    items: [{ full_name: 'a/public', private: false }, { full_name: 'a/secret', private: true }, { full_name: 'a/internal', visibility: 'internal' }] }), { status: 200 }));
  const projects = await fetchGitHubProjects({ token: 'test-only-token' });
  assert.deepEqual(projects.map((project) => project.fullName), ['a/public']);
  assert.throws(() => projectFromGitHub({ full_name: 'a/secret', private: true }), /公开/);
});

test('Search errors and incomplete_results reject, instead of succeeding with false zeroes', async (t) => {
  const mock = t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ total_count: 1, incomplete_results: true, items: [] }), { status: 200 }));
  await assert.rejects(fetchGitHubProjects(), /不完整结果/);
  mock.mock.mockImplementation(async () => new Response('{}', { status: 403 }));
  await assert.rejects(fetchGitHubProjects(), /403/);
});

test('saved snapshot retains structurally valid, traceable observations as collection evolves', async (t) => {
  let saved, history;
  try {
    saved = JSON.parse(await readFile(new URL('../src/data/github-snapshot.json', import.meta.url), 'utf8'));
    history = JSON.parse(await readFile(new URL('../src/data/star-history.json', import.meta.url), 'utf8'));
  } catch (error) {
    // 本地采集数据是 gitignore 的：CI 与干净检出没有这两份文件，跳过而不是失败。
    if (error.code === 'ENOENT') return t.skip('本地采集数据不存在（CI/干净检出跳过）');
    throw error;
  }
  assert.ok(saved.projects.length > 0);
  assert.equal(new Set(saved.projects.map((project) => project.fullName.toLowerCase())).size, saved.projects.length);
  for (const project of saved.projects) {
    assert.match(project.fullName, /^[\w.-]+\/[\w.-]+$/);
    assert.ok(['available', 'unavailable', 'unverified'].includes(project.availability));
    assert.ok(project.provenance, `${project.fullName} must identify its source`);
    for (const field of ['stars', 'forks', 'openIssues', 'contributors']) assert.ok(project[field] === null || Number.isSafeInteger(project[field]) && project[field] >= 0);
    if (project.fetchedAt) assert.ok(Number.isFinite(Date.parse(project.fetchedAt)));
    if (project.stars !== null) assert.ok(project.fetchedAt || project.sampleDate, `${project.fullName} must identify a sampling time or date`);
  }
  for (const samples of Object.values(history)) {
    for (const [date, count] of Object.entries(samples)) {
      assert.match(date, /^\d{4}-\d{2}-\d{2}$/);
      assert.ok(Number.isSafeInteger(count) && count >= 0);
    }
  }
});

test('loading saved data uses persisted sampling times and preserves original history', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url) => new Response(JSON.stringify(String(url).endsWith('star-history.json')
    ? { 'a/one': { '2026-09-24': 120 } }
    : { projects: [fixture('a/one', { fetchedAt: null })], fetchedAt: null, warnings: ['historical sample'] }), { status: 200 }));
  const snapshot = await loadDashboardData();
  assert.equal(snapshot.lastUpdated, null);
  assert.equal(snapshot.projects[0].weekStars, null);
  assert.equal(snapshot.history['a/one']['2026-09-24'], 120);
  assert.equal(snapshot.warning, 'historical sample');
});

test('translation prefers Google and reports the provider that served the text', async (t) => {
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    seen.push(String(url));
    if (String(url).includes('translate.googleapis.com')) {
      return new Response(JSON.stringify([[['开发工具', 'Developer tool', null, null, 10], ['套件', ' suite', null, null, 10]], null, 'en']), { status: 200 });
    }
    return new Response('{}', { status: 503 });
  });
  const result = await translateWithProvider('Developer tool suite');
  assert.deepEqual(result, { text: '开发工具套件', provider: 'google' });
  assert.equal(seen.length, 1); // No MyMemory fallback request once Google answers.
});

test('translation falls back to MyMemory when Google is unavailable', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url) => String(url).includes('translate.googleapis.com')
    ? new Response('{}', { status: 429 })
    : new Response(JSON.stringify({ responseStatus: 200, responseData: { translatedText: '开发工具' } }), { status: 200 }));
  const result = await translateWithProvider('Developer tool');
  assert.deepEqual(result, { text: '开发工具', provider: 'mymemory' });
});

test('explicit translation preserves source and leaves text untouched on service error', async (t) => {
  const mock = t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ responseStatus: 200, responseData: { translatedText: '开发工具' } }), { status: 200 }));
  const projects = [{ description: 'Developer tool' }];
  assert.equal((await translateProjects(projects)).translated, 1);
  assert.equal(projects[0].originalDescription, 'Developer tool');
  mock.mock.mockImplementation(async () => new Response('{}', { status: 503 }));
  const failed = [{ description: 'Original description' }];
  assert.equal((await translateProjects(failed)).translated, 0);
  assert.equal(failed[0].description, 'Original description');
});

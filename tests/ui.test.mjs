import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { setImmediate as nextTurn } from 'node:timers/promises';
import * as data from '../src/data/github-data.js';
import * as business from '../src/data/business-verticals.js';
import * as pushes from '../src/data/push-activity.js';
import { previousUtcDate } from '../src/data/history.js';

// Execute the actual application module against a minimal rendering sink.
// This covers data-to-HTML and failure behavior; browser layout is tested separately.
const source = (await readFile(new URL('../app.js', import.meta.url), 'utf8'))
  .replace(/^\s*import\s+\{[^}]+\}\s+from\s+['"][^'"]+['"];?\s*$/gm, '');

function element() {
  const classes = new Set();
  const handlers = new Map();
  const attributes = new Map();
  return {
    innerHTML: '', textContent: '', value: '', style: {}, dataset: {}, hidden: false,
    classList: {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      toggle(name, force = !classes.has(name)) { force ? classes.add(name) : classes.delete(name); return force; },
    },
    addEventListener(name, callback) { handlers.set(name, callback); },
    setAttribute(name, value) { attributes.set(name, value); },
    getAttribute(name) { return attributes.get(name); },
    async emit(name, event = {}) { return handlers.get(name)?.({ target: this, ...event }); },
    focus() {}, click() {}, querySelectorAll: () => [],
  };
}

function fixtures(count = 1, { category = 'web', prefix = 'web', baseStars = 1000 } = {}) {
  const now = Date.now();
  const projects = Array.from({ length: count }, (_, index) => ({
    fullName: `test/${prefix}-${index}`, name: `${prefix}-${index}`, description: 'A public repository',
    stars: baseStars + index, forks: 125, contributors: null, license: 'MIT', category,
    createdAt: new Date(now - 2 * 86400000).toISOString(),
    pushedAt: new Date(now - 3600000).toISOString(), fetchedAt: new Date(now - 60000).toISOString(),
  }));
  const history = Object.fromEntries(projects.map((project, index) => [project.fullName, {
    [previousUtcDate(now, 1)]: project.stars - 1,
    [previousUtcDate(now, 7)]: project.stars - 10 - index,
    [previousUtcDate(now, 30)]: project.stars + index,
  }]));
  return { projects, history };
}

function officialHistory(projects) {
  const now = Date.now();
  const date = new Date(now); date.setUTCHours(0, 0, 0, 0);
  const anchor = date.getTime() - date.getUTCDay() * 86400000;
  return { schemaVersion: 1, repositories: Object.fromEntries(projects.map((p, i) => [p.fullName, {
    source: 'github-star-history', fetchedAt: new Date(now).toISOString(),
    weeks: Array.from({ length: 6 }, (_, offset) => {
      const week = anchor - offset * 7 * 86400000;
      const days = Array.from({ length: 7 }, (_, day) => week + (day + 1) * 86400000 <= Date.parse(p.createdAt) ? 0 : i + 1);
      return { week: week / 1000, total: days.reduce((a, b) => a + b, 0), days };
    }),
  }])), status: {} };
}

async function startApp({ projects, history = {}, starActivity = officialHistory(projects), liveFetch = async () => { throw new Error('offline test'); }, historyFetch = async (_projects, cache) => cache,
  readmeFetch = async () => '', translateText = async text => text, browser = {} }) {
  const elements = new Map();
  const get = (selector) => { if (!elements.has(selector)) elements.set(selector, element()); return elements.get(selector); };
  const document = { ...element(), body: element(), querySelector: get, querySelectorAll: () => [] };
  const storage = { getItem: () => null, setItem() {}, removeItem() {} };
  let fetchLive = liveFetch;
  let fetchHistory = historyFetch;
  let loadSaved = async () => data.assembleSnapshot(structuredClone(projects), { history: structuredClone(history), starActivity, source: 'cached' });
  const window = {};
  const context = vm.createContext({
    ...data, ...business, ...pushes, document, window, sessionStorage: storage, localStorage: storage,
    loadDashboardData: (...args) => loadSaved(...args), fetchGitHubProjects: (...args) => fetchLive(...args),
    refreshStarActivity: (...args) => fetchHistory(...args), fetchReadmeExcerpt: readmeFetch, translateText,
    AbortController, setTimeout: (fn, ms) => setTimeout(fn, ms)?.unref?.() ?? 1, clearTimeout: (id) => clearTimeout(id), setInterval: () => 1,
    ...browser,
  });
  await vm.runInContext(`(async () => { ${source}\n })()`, context, { filename: 'app.js' });
  await nextTurn(); // Let the application's initial automatic refresh settle.
  // The original regressions below explicitly exercise the retained net mode.
  assert.equal(get('#refreshButton').disabled, false);
  return { get, document, app: window.githubPulse, setFetch: (fetcher) => { fetchLive = fetcher; }, setLoad: (loader) => { loadSaved = loader; }, setHistoryFetch: (fetcher) => { fetchHistory = fetcher; } };
}
const rowCount = (html) => (html.match(/class="repo-row"/g) || []).length;

test('default UI renders expandable surge and new-project boards', async () => {
  const { projects } = fixtures(35);
  const now = Date.now();
  const date = new Date(now); date.setUTCHours(0, 0, 0, 0);
  const anchor = date.getTime() - date.getUTCDay() * 86400000;
  const starActivity = { schemaVersion: 1, repositories: Object.fromEntries(projects.map((p, i) => [p.fullName, {
    source: 'github-star-history', fetchedAt: new Date(now).toISOString(),
    weeks: Array.from({ length: 6 }, (_, offset) => ({ week: (anchor - offset * 7 * 86400000) / 1000, total: 7 * (i + 1), days: Array(7).fill(i + 1) })),
  }])), status: {} };
  const ui = await startApp({ projects, starActivity, mode: 'added' });
  assert.equal(rowCount(ui.get('#surgeBoardTable').innerHTML), 5);
  assert.equal(rowCount(ui.get('#newBoardTable').innerHTML), 5);
  await ui.get('#surgeExpand').emit('click');
  await ui.get('#newExpand').emit('click');
  assert.equal(rowCount(ui.get('#surgeBoardTable').innerHTML), 30);
  assert.ok(ui.get('#surgeBoardTable').innerHTML.includes('test/web-34'));
  assert.match(ui.get('#surgeNote').textContent, /GitHub 官方历史/);
  assert.equal(rowCount(ui.get('#newBoardTable').innerHTML), 10); // default 7-day tab
  assert.match(ui.get('#newNote').textContent, /GitHub 官方历史/);
  await ui.get('#newTabs').emit('click', { target: { closest: () => ({ dataset: { days: '30' } }) } });
  assert.equal(rowCount(ui.get('#newBoardTable').innerHTML), 5);
  await ui.get('#newExpand').emit('click');
  assert.equal(rowCount(ui.get('#newBoardTable').innerHTML), 30);
  assert.ok(ui.get('#newBoardTable').innerHTML.includes('test/web-34'));
  assert.ok(!ui.get('#newBoardTable').innerHTML.includes('test/web-0<'));
  await ui.get('#newTabs').emit('click', { target: { closest: () => ({ dataset: { days: '3' } }) } });
  await ui.get('#newExpand').emit('click');
  assert.equal(rowCount(ui.get('#newBoardTable').innerHTML), 10);
  await ui.get('#surgeTabs').emit('click', { target: { closest: () => ({ dataset: { days: '30' } }) } });
  await ui.get('#surgeExpand').emit('click');
  assert.equal(rowCount(ui.get('#surgeBoardTable').innerHTML), 30);
  assert.equal(rowCount(ui.get('#newBoardTable').innerHTML), 10);
  assert.match(ui.get('#newNote').textContent, /GitHub 官方历史/);
});

test('unavailable official history reports fetching failure instead of instructing a 30-day wait', async () => {
  const ui = await startApp({ ...fixtures(), mode: 'added', starActivity: { schemaVersion: 1, repositories: {},
    status: { attemptedAt: new Date().toISOString(), message: 'GitHub 历史接口 HTTP 403：请求额度受限' } } });
  assert.match(ui.get('#historyStatus').textContent, /403/);
  assert.match(ui.get('#newBoardTable').innerHTML, /403/);
  assert.ok(!ui.get('#newBoardTable').innerHTML.includes('持续采样满'));
  assert.equal(rowCount(ui.get('#repositoryTable').innerHTML), 1);
});

test('repository directory carries a persistent three-year scope hint', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const directory = html.slice(html.indexOf('id="directory"'), html.indexOf('id="repositoryTable"'));
  assert.match(directory, /仅收录近三年创建的工程/);
  assert.match(directory, /scope-badge/);
});

test('年度总星榜默认只展示今年，切换年份、筛选及刷新后只渲染所选年的 Top 30', async () => {
  const fresh = fixtures(35);
  const year = new Date().getUTCFullYear();
  fresh.projects.forEach(p => { p.createdAt = `${year}-01-01T00:00:00Z`; });
  const annual = fixtures(35, { prefix: 'annual', baseStars: 90000 });
  annual.projects.forEach(p => { p.createdAt = `${year - 1}-06-01T00:00:00Z`; });
  const old = fixtures(1, { prefix: 'old', baseStars: 1000000 });
  old.projects[0].createdAt = `${year - 1}-01-01T00:00:00Z`;
  const projects = [...fresh.projects, ...annual.projects, ...old.projects];
  const ui = await startApp({ projects });
  assert.ok(!ui.get('#newBoardTable').innerHTML.includes('test/old-0'));
  // 已收录的成熟工程仍可进入飙升榜；三年范围外的工程由统一入口剔除。
  assert.ok(ui.get('#surgeBoardTable').innerHTML.includes('test/old-0'));
  const tabs = ui.get('#yearlyTabs');
  const board = ui.get('#yearlyBoard');
  const chooseYear = value => tabs.emit('click', { target: { closest: () => ({ dataset: { year: String(value) } }) } });
  const checkYear = (expected, count) => {
    assert.equal((tabs.innerHTML.match(/aria-pressed="true"/g) || []).length, 1);
    assert.match(tabs.innerHTML, new RegExp(`data-year="${expected}"[^>]+aria-pressed="true"`));
    assert.deepEqual([...board.innerHTML.matchAll(/data-year="(\d+)"/g)].map(m => Number(m[1])), [expected]);
    assert.doesNotMatch(board.innerHTML, /<details class="yearly-group"/);
    assert.equal(rowCount(board.innerHTML), count);
  };
  assert.deepEqual([...tabs.innerHTML.matchAll(/data-year="(\d+)"/g)].map(m => Number(m[1])), data.recentYears());
  checkYear(year, 30);
  assert.ok(board.innerHTML.includes('test/web-34'));
  assert.ok(!board.innerHTML.includes('test/annual-'));
  await chooseYear(year - 1);
  checkYear(year - 1, 30);
  assert.ok(board.innerHTML.includes('test/annual-34'));
  assert.ok(!board.innerHTML.includes('test/web-'));
  assert.ok(!board.innerHTML.includes('test/annual-0<'));
  await ui.app.refresh({ silent: true });
  checkYear(year - 1, 30);
  ui.get('#searchInput').value = 'test/web-';
  await ui.get('#searchInput').emit('input');
  await new Promise(resolve => setTimeout(resolve, 220));
  checkYear(year - 1, 0);
  assert.ok(board.innerHTML.includes(`${year - 1} 年暂无符合筛选`));
  await chooseYear(year);
  checkYear(year, 30);
  await chooseYear(year - 4);
  checkYear(year, 30);
});

test('browser refresh discovers three recent cohorts and rotates one of four annual cohorts per batch', async () => {
  const queries = [];
  const ui = await startApp({ ...fixtures(), liveFetch: async options => {
    queries.push(options.queries);
    return fixtures().projects;
  } });
  for (let i = 0; i < 4; i++) await ui.app.refresh({ silent: true });
  assert.ok(queries.every(batch => batch.length === 4));
  assert.equal(new Set(queries.map(batch => batch[3])).size, 4);
  assert.equal(new Set(queries[0].slice(0, 3)).size, 3);
});

test('a real API-shaped repository with null contributors completes all rendering', async () => {
  const { projects, history } = fixtures();
  const ui = await startApp({ projects, history });
  assert.equal(ui.get('#trackedCount').textContent, '1');
  assert.equal(rowCount(ui.get('#opportunityTable').innerHTML), 1);
  assert.equal(rowCount(ui.get('#newBoardTable').innerHTML), 1);
  assert.equal(rowCount(ui.get('#repositoryTable').innerHTML), 1);
  assert.equal(ui.app.getSnapshot().projects[0].contributors, null);
});

test('external descriptions remain escaped text in every repository row', async () => {
  const fixture = fixtures();
  fixture.projects[0].pushedAt = fixture.projects[0].fetchedAt = new Date().toISOString();
  fixture.projects[0].description = '<img src=x onerror="alert(1)"> & <script>bad()</script>';
  fixture.projects[0].language = '"><img src=x>';
  const ui = await startApp({ ...fixture, browser: { window: { location: { hash: '#activity' } } } });
  for (const selector of ['#repositoryTable', '#newBoardTable', '#surgeBoardTable', '#activityList', '#opportunityTable']) {
    const html = ui.get(selector).innerHTML;
    assert.ok(html.includes('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;'));
    assert.ok(html.includes('&amp; &lt;script&gt;bad()&lt;/script&gt;'));
    assert.ok(!html.includes('<img') && !html.includes('<script>'));
  }
});

test('monthly new-project tab uses official additions across period changes', async () => {
  const ui = await startApp(fixtures(35));
  await ui.get('#newTabs').emit('click', { target: { closest: () => ({ dataset: { days: '30' } }) } });
  await ui.get('#newExpand').emit('click');
  const html = ui.get('#newBoardTable').innerHTML;
  assert.equal(rowCount(html), 30);
  assert.ok(html.includes('test/web-34'));
  assert.ok(html.includes('test/web-29'));
  assert.ok(!html.includes('test/web-0<'));
  assert.ok(!html.includes('negative'));
  assert.equal(rowCount(ui.get('#newBoardTable').innerHTML), 30);
  await ui.get('#newTabs').emit('click', { target: { closest: () => ({ dataset: { days: '7' } }) } });
  await ui.get('#newExpand').emit('click');
  assert.equal(rowCount(ui.get('#newBoardTable').innerHTML), 10);
});

test('领域筛选在榜单排名之前生效，独立数据概览始终统计全部已核验工程', async () => {
  const web = fixtures(12);
  const ai = fixtures(12, { category: 'ai', prefix: 'ai', baseStars: 100000 });
  const ui = await startApp({ projects: [...ai.projects, ...web.projects], history: { ...ai.history, ...web.history } });
  await ui.get('#categoryTabs').emit('click', { target: { closest: () => ({ dataset: { category: 'web' } }) } });
  await ui.get('#newExpand').emit('click');
  assert.equal(ui.get('#trackedCount').textContent, '24');
  assert.equal(rowCount(ui.get('#repositoryTable').innerHTML), 12);
  assert.equal(rowCount(ui.get('#newBoardTable').innerHTML), 10);
  assert.ok(ui.get('#newBoardTable').innerHTML.includes('test/web-11'));
  assert.ok(!ui.get('#newBoardTable').innerHTML.includes('test/ai-'));
});

test('failed live and snapshot refresh preserve the last real observations without simulated increments', async () => {
  const fixture = fixtures();
  const live = { ...fixture.projects[0], stars: 4321, fetchedAt: new Date().toISOString() };
  const ui = await startApp({ ...fixture, liveFetch: async () => [live] });
  assert.equal(ui.app.getSnapshot().projects[0].stars, 4321);
  const before = ui.app.getSnapshot().projects.map((project) => ({ name: project.fullName, stars: project.stars, fetchedAt: project.fetchedAt }));
  ui.setFetch(async () => { throw new Error('GitHub API HTTP 403'); });
  ui.setLoad(async () => { throw new Error('Snapshot network unavailable'); });
  await ui.app.refresh();
  const after = ui.app.getSnapshot().projects.map((project) => ({ name: project.fullName, stars: project.stars, fetchedAt: project.fetchedAt }));
  assert.deepEqual(after, before);
  assert.match(ui.get('#dataStatus').textContent, /403/);
  assert.match(ui.get('#dataStatus').textContent, /保留最近可用快照/);
  assert.equal(ui.get('#refreshButton').disabled, false);
});

test('persisted Chinese descriptions render by default with the original preserved as tooltip', async () => {
  const fixture = fixtures();
  fixture.projects[0].descriptionZh = '一个公开的仓库';
  const ui = await startApp(fixture);
  const html = ui.get('#repositoryTable').innerHTML;
  assert.ok(html.includes('一个公开的仓库'));
  assert.ok(html.includes('机器翻译'));
  assert.ok(html.includes('title="A public repository"'));
});

test('简介突出真实主题，展开时保留全部主题和即时翻译前的原文', async () => {
  const fixture = fixtures();
  Object.assign(fixture.projects[0], {
    language: 'Python', topics: ['python', 'cli', 'CLI', 'self-hosted', 'docker', 'react', 'rag', '<img src=x>'],
    originalDescription: 'Organize notes with Docker.', description: '使用 Docker 整理笔记。',
  });
  const ui = await startApp(fixture);
  for (const selector of ['#repositoryTable', '#newBoardTable', '#surgeBoardTable', '#yearlyBoard']) {
    const html = ui.get(selector).innerHTML;
    assert.ok(html.includes('title="Organize notes with Docker."'));
    assert.equal(html.split('使用 Docker 整理笔记。').length, 2);
    assert.ok(html.includes('仓库主题</span>命令行工具 · 自托管 · React · 检索增强生成'));
    assert.ok(html.includes('全部主题</span>python · cli · self-hosted · docker · react · rag · &lt;img src=x&gt;'));
    assert.ok(html.includes('最近推送 ' + fixture.projects[0].pushedAt.slice(0, 10)));
    assert.ok(!html.includes('<img'));
  }
});

test('缺少简介和推送记录时不推断功能，也不虚构维护时间', async () => {
  const fixture = fixtures();
  Object.assign(fixture.projects[0], { description: '  ', pushedAt: null, topics: [] });
  const ui = await startApp(fixture);
  const html = ui.get('#repositoryTable').innerHTML;
  assert.match(html, /未填写简介/);
  assert.doesNotMatch(html, /最近推送|仓库主题|机器翻译/);
  assert.match(html, /https:\/\/github.com\/test\/web-0#readme/);
});

test('概览和补齐历史不触发隐藏工程的摘要请求，切回榜单保留筛选和展开状态', async () => {
  const handlers = new Map();
  const location = { hash: '#overview' };
  let visibility;
  const requests = [];
  const ui = await startApp({ ...fixtures(12), browser: {
    window: { location, addEventListener(type, listener) { handlers.set(type, listener); } },
    AbortSignal,
    IntersectionObserver: class {
      constructor(callback) { visibility = callback; }
      observe() {}
      unobserve() {}
    },
    async fetch(url) {
      if (url.startsWith('./api/readme-summary?')) requests.push(url);
      return { ok: false, status: 404 };
    },
  } });
  const go = hash => { location.hash = hash; handlers.get('hashchange')(); };
  assert.equal(ui.get('#overview').hidden, false);
  assert.equal(ui.get('#boardsView').hidden, true);
  assert.equal(ui.get('.search-box').hidden, true);
  assert.equal(ui.get('.breadcrumb strong').textContent, '数据概览');
  go('#surging');
  ui.get('#searchInput').value = 'test/web';
  await ui.get('#surgeExpand').emit('click');
  assert.equal(ui.get('#surgeExpand').getAttribute('aria-expanded'), 'true');
  const target = { ...element(), isConnected: true, dataset: { project: 'test/web-0', version: 'test/web-0|v1' } };
  visibility([{ target, isIntersecting: true }]);
  go('#summaryHistory');
  assert.equal(ui.get('#overview').hidden, false);
  assert.equal(ui.get('#boardsView').hidden, true);
  visibility([{ target: { ...target }, isIntersecting: true }]);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual(requests, []);
  go('#rankings');
  assert.equal(ui.get('#overview').hidden, true);
  assert.equal(ui.get('#boardsView').hidden, false);
  assert.equal(ui.get('.search-box').hidden, false);
  assert.equal(ui.get('.breadcrumb strong').textContent, '新建工程榜');
  assert.equal(ui.get('#searchInput').value, 'test/web');
  assert.equal(ui.get('#surgeExpand').getAttribute('aria-expanded'), 'true');
});

test('无需展开即可看到中文摘要，跳过快速滚过的工程，跨榜单复用同一请求', async () => {
  let visibility;
  const requests = [];
  const ui = await startApp({ ...fixtures(2), browser: {
    AbortSignal,
    IntersectionObserver: class {
      constructor(callback) { visibility = callback; }
      observe() {}
      unobserve() {}
    },
    async fetch(url, options) {
      if (!url.startsWith('./api/readme-summary?')) return { ok: false, status: 404 };
      requests.push([url, options.headers['X-Pulse-Summary'], options.credentials]);
      return Response.json({ purpose: '从文档构建索引。', features: ['解析 <img>', '离线搜索'], scenarios: ['团队知识库'], source: 'deepseek' });
    },
  } });
  const html = ui.get('#repositoryTable').innerHTML;
  assert.match(html, /class="repo-name"[\s\S]*?class="repo-summary"[\s\S]*?<details class="repo-extra"/);
  function row(project) {
    const badge = element();
    return { ...element(), isConnected: true, dataset: { project, version: project + '|v1' },
      badge, parentElement: { querySelector: () => badge } };
  }
  const first = row('test/web-0'), second = row('test/web-0'), skipped = row('test/web-1');
  visibility([first, second, skipped].map(target => ({ target, isIntersecting: true })));
  visibility([{ target: skipped, isIntersecting: false }]);
  assert.equal(requests.length, 0);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual(requests, [['./api/readme-summary?repo=test%2Fweb-0', '1', 'omit']]);
  assert.match(first.innerHTML, /工程用途.*从文档构建索引。.*核心功能.*解析 &lt;img&gt; · 离线搜索.*适用场景.*团队知识库/);
  assert.equal(first.badge.textContent, 'DeepSeek 总结');
  assert.equal(second.innerHTML, first.innerHTML);
  assert.equal(skipped.innerHTML, '');
});

test('跨榜单展开同一仓库只读一次 README，翻译按需触发并可切回原文', async () => {
  const original = '工具箱 converts local files to documents. <img src=x>';
  let requests = 0, translations = 0;
  const ui = await startApp({
    ...fixtures(), readmeFetch: async () => { requests++; return original; },
    translateText: async (text, options) => { assert.equal(options.skipChinese, false); translations++; return '将本地文件转换为文档。'; },
  });
  assert.equal(requests, 0);
  async function expand(scope, row) {
    const target = { open: true, matches: () => true, dataset: { key: scope + ':test/web-0', project: 'test/web-0' },
      querySelector: selector => ui.get(row + selector) };
    await ui.document.emit('toggle', { target });
  }
  await expand('directory', 'directory');
  await expand('surge', 'surge');
  await nextTurn();
  assert.equal(requests, 1);
  assert.equal(translations, 0);
  const output = ui.get('directory.repo-readme');
  const button = ui.get('directory.readme-translate');
  assert.equal(output.textContent, original);
  assert.equal(output.innerHTML, '');
  await button.onclick();
  assert.equal(output.textContent, '将本地文件转换为文档。');
  await expand('directory', 'redrawn');
  await nextTurn();
  assert.equal(ui.get('redrawn.repo-readme').textContent, '将本地文件转换为文档。');
  assert.equal(ui.get('surge.repo-readme').textContent, original);
  await ui.get('redrawn.readme-translate').onclick();
  assert.equal(ui.get('redrawn.repo-readme').textContent, original);
  assert.equal(translations, 1);
});

test('无简介时用已取得的 README 补充预览，读取失败时保留原有内容', async () => {
  for (const offline of [false, true]) {
    const fixture = fixtures();
    fixture.projects[0].description = '';
    const text = '用来在仓库间同步项目说明的工具。';
    const ui = await startApp({ ...fixture, readmeFetch: async () => {
      if (offline) throw new Error('offline');
      return text;
    } });
    const intro = element();
    intro.textContent = '仓库未填写简介。';
    const target = { open: true, matches: () => true, dataset: { key: 'directory:test/web-0', project: 'test/web-0' },
      querySelector: ui.get, parentElement: { querySelector: () => intro } };
    await ui.document.emit('toggle', { target });
    await nextTurn();
    assert.equal(intro.textContent, offline ? '仓库未填写简介。' : 'README 摘录 · ' + text);
    if (offline) assert.match(ui.get('.repo-readme').textContent, /暂时无法读取/);
  }
});

test('repository rows expose primary and secondary classification labels', async () => {
  const fixture = fixtures();
  Object.assign(fixture.projects[0], {
    fullName: 'morluto/rea', name: 'rea', category: 'mobile', categoryVersion: 1,
    description: 'Reverse engineer anything with agents, from app behavior down to native binaries.',
    topics: ['agent-skills', 'ai-agents', 'binary-analysis', 'claude-code', 'cli', 'developer-tools', 'llm', 'mcp', 'reverse-engineering', 'static-analysis'],
  });
  const ui = await startApp(fixture);
  const html = ui.get('#repositoryTable').innerHTML;
  assert.ok(html.includes('AI &amp; 机器学习'));
  assert.ok(html.includes('安全'));
  assert.ok(html.includes('开发者工具'));
  ui.get('#searchInput').value = '安全';
  await ui.get('#searchInput').emit('input');
  await new Promise((resolve) => setTimeout(resolve, 250)); // search input is debounced
  assert.equal(ui.get('#trackedCount').textContent, '1');
  assert.ok(ui.get('#repositoryTable').innerHTML.includes('morluto/rea'));
});

test('unknown Stars remain browsable and a newer unavailable observation removes an old live row', async () => {
  const fixture = fixtures();
  fixture.projects.push({ fullName: 'test/unknown-stars', stars: null, contributors: null, fetchedAt: new Date().toISOString() });
  const ui = await startApp(fixture);
  assert.equal(rowCount(ui.get('#repositoryTable').innerHTML), 2);
  assert.ok(ui.get('#repositoryTable').innerHTML.includes('test/unknown-stars'));
  assert.equal(ui.get('#loadMore').hidden, true);
  const gone = { ...fixture.projects[0], fetchedAt: null, availability: 'unavailable', lastAttemptAt: new Date().toISOString() };
  ui.setLoad(async () => data.assembleSnapshot([gone, fixture.projects[1]], { history: fixture.history }));
  await ui.app.refresh({ silent: true });
  assert.equal(ui.get('#trackedCount').textContent, '1');
  assert.equal(rowCount(ui.get('#repositoryTable').innerHTML), 1);
  assert.ok(!ui.get('#repositoryTable').innerHTML.includes('test/web-0'));
});

test('board expansion survives refresh, collapses explicitly and resets when filtering', async () => {
  const ui = await startApp(fixtures(35));
  assert.equal(rowCount(ui.get('#surgeBoardTable').innerHTML), 5);
  assert.equal(ui.get('#surgeExpand').getAttribute('aria-expanded'), 'false');
  await ui.get('#surgeExpand').emit('click');
  assert.equal(rowCount(ui.get('#surgeBoardTable').innerHTML), 30);
  assert.equal(ui.get('#surgeExpand').getAttribute('aria-expanded'), 'true');
  await ui.app.refresh({ silent: true });
  assert.equal(rowCount(ui.get('#surgeBoardTable').innerHTML), 30);
  await ui.get('#surgeExpand').emit('click');
  assert.equal(rowCount(ui.get('#surgeBoardTable').innerHTML), 5);
  await ui.get('#surgeExpand').emit('click');
  await ui.get('#categoryTabs').emit('click', { target: { closest: () => ({ dataset: { category: 'web' } }) } });
  assert.equal(rowCount(ui.get('#surgeBoardTable').innerHTML), 5);
});

test('directory pages retain global ordering and rank numbers, and filters return to page one', async () => {
  const ui = await startApp(fixtures(35));
  const pageOne = ui.get('#repositoryTable').innerHTML;
  assert.equal(rowCount(pageOne), 15);
  assert.ok(pageOne.includes('test/web-34'));
  assert.equal(ui.get('#previousPage').disabled, true);
  await ui.get('#loadMore').emit('click');
  const pageTwo = ui.get('#repositoryTable').innerHTML;
  assert.equal(rowCount(pageTwo), 15);
  assert.ok(pageTwo.includes('test/web-19'));
  assert.ok(!pageTwo.includes('test/web-34<'));
  assert.ok(pageTwo.includes('class="repo-rank">16'));
  await ui.get('#loadMore').emit('click');
  assert.equal(rowCount(ui.get('#repositoryTable').innerHTML), 5);
  assert.equal(ui.get('#loadMore').disabled, true);
  await ui.get('#previousPage').emit('click');
  assert.equal(ui.get('#pageStatus').textContent, '第 2 / 3 页');
  await ui.get('#categoryTabs').emit('click', { target: { closest: () => ({ dataset: { category: 'web' } }) } });
  assert.equal(ui.get('#pageStatus').textContent, '第 1 / 3 页');
  ui.get('#searchInput').value = 'does-not-exist';
  await ui.get('#searchInput').emit('input');
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(rowCount(ui.get('#repositoryTable').innerHTML), 0);
  assert.equal(ui.get('#loadMore').hidden, true);
});

test('removed trend view has no chart, navigation or mode controls', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(!html.includes('id="trend"'));
  assert.ok(!html.includes('href="#trend"'));
  assert.ok(!html.includes('growthMode'));
  const ui = await startApp(fixtures());
  assert.match(ui.get('#growthMetricLabel').textContent, /一周新增 Stars.*截至/);
  assert.notEqual(ui.get('#weeklyStars').textContent, '待获取');
});

test('directory sorts comparable growth first and labels older cached windows', async () => {
  const { projects } = fixtures(3);
  projects.forEach(project => { project.createdAt = new Date(Date.now() - 60 * 86400000).toISOString(); });
  const [fresh, stale, unknown] = projects;
  const starActivity = officialHistory(projects);
  delete starActivity.repositories[unknown.fullName];
  unknown.stars = 100000;
  const old = starActivity.repositories[stale.fullName];
  old.fetchedAt = new Date(Date.now() - 86400000).toISOString();
  old.weeks = old.weeks.map(week => ({ week: week.week - 7 * 86400, days: Array(7).fill(100), total: 700 }));
  const ui = await startApp({ projects, starActivity });
  const html = ui.get('#repositoryTable').innerHTML;
  const names = [...html.matchAll(/class="repo-link"[^>]*>([^<]+)</g)].map(match => match[1]);
  assert.deepEqual(names, [fresh.fullName, unknown.fullName, stale.fullName]);
  const cutoff = data.assembleSnapshot(projects, { starActivity }).projects.find(p => p.fullName === stale.fullName).activityWindowEnd;
  const label = new Date(cutoff).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  assert.ok(html.includes(`缓存 7 日新增 · 截至 ${label}`));
});

test('live metadata refresh preserves unchanged translations and manual classification', async () => {
  const fixture = fixtures();
  Object.assign(fixture.projects[0], { githubId: 123, descriptionZh: '已持久化中文', descriptionZhProvider: 'google', categoryOverride: 'security' });
  const live = data.projectFromGitHub({ id: 123, full_name: fixture.projects[0].fullName,
    description: fixture.projects[0].description, stargazers_count: 2000,
    created_at: fixture.projects[0].createdAt, private: false }, new Date().toISOString());
  const ui = await startApp({ ...fixture, liveFetch: async () => [live] });
  const project = ui.app.getSnapshot().projects[0];
  assert.equal(project.descriptionZh, '已持久化中文');
  assert.equal(project.categoryOverride, 'security');
  assert.equal(project.category, 'security');
  assert.equal(project.stars, 2000);
  assert.ok(ui.get('#repositoryTable').innerHTML.includes('已持久化中文'));
});

test('browser refresh cannot retain out-of-scope rows after the saved snapshot prunes them', async () => {
  const fixture = fixtures(2);
  fixture.projects[0].createdAt = '2020-01-01T00:00:00Z';
  const ui = await startApp(fixture);
  ui.setLoad(async () => data.assembleSnapshot([fixture.projects[1]]));
  await ui.app.refresh({ silent: true });
  assert.equal(ui.app.getSnapshot().projects.length, 1);
  assert.equal(ui.get('#trackedCount').textContent, '1');
  assert.ok(!ui.get('#repositoryTable').innerHTML.includes(fixture.projects[0].fullName));
});

test('live repository renames retain one identity and the official history', async () => {
  const fixture = fixtures();
  fixture.projects[0].githubId = 456;
  const renamed = { ...fixture.projects[0], fullName: 'new-owner/renamed', fetchedAt: new Date().toISOString() };
  const ui = await startApp({ ...fixture, liveFetch: async () => [renamed] });
  assert.equal(ui.app.getSnapshot().projects.length, 1);
  assert.equal(ui.app.getSnapshot().projects[0].fullName, 'new-owner/renamed');
  assert.ok(ui.app.getSnapshot().projects[0].weekAdded > 0);
  assert.equal(ui.get('#trackedCount').textContent, '1');
});

test('a reused repository name cannot inherit the old identity history during rendering or another saved refresh', async () => {
  const fixture = fixtures();
  Object.assign(fixture.projects[0], { githubId: 10, createdAt: new Date(Date.now() - 60 * 86400000).toISOString() });
  const replacement = { ...fixture.projects[0], githubId: 20, createdAt: new Date(Date.now() - 2 * 86400000).toISOString(), fetchedAt: new Date().toISOString() };
  const ui = await startApp({ ...fixture, liveFetch: async () => [replacement] });
  assert.equal(ui.app.getSnapshot().projects[0].githubId, 20);
  assert.equal(ui.app.getSnapshot().projects[0].weekAdded, null);
  await ui.app.refresh({ silent: true });
  assert.equal(ui.app.getSnapshot().projects[0].githubId, 20);
  assert.equal(ui.app.getSnapshot().projects[0].weekAdded, null);
});

test('new identity history survives a later refresh from an older saved identity', async () => {
  const fixture = fixtures();
  Object.assign(fixture.projects[0], { githubId: 10, createdAt: new Date(Date.now() - 60 * 86400000).toISOString() });
  const replacement = { ...fixture.projects[0], githubId: 20, createdAt: new Date(Date.now() - 2 * 86400000).toISOString(), fetchedAt: new Date().toISOString() };
  const ui = await startApp({ ...fixture, liveFetch: async () => [replacement], historyFetch: async projects => officialHistory(projects) });
  const expected = ui.app.getSnapshot().projects[0].weekAdded;
  assert.ok(expected > 0);
  ui.setHistoryFetch(async (_projects, cache) => cache);
  await ui.app.refresh({ silent: true });
  assert.equal(ui.app.getSnapshot().projects[0].githubId, 20);
  assert.equal(ui.app.getSnapshot().projects[0].weekAdded, expected);
});


test('首屏先渲染预计算，全量数据到达后替换', async () => {
  const elements = new Map();
  const get = (selector) => { if (!elements.has(selector)) elements.set(selector, element()); return elements.get(selector); };
  const document = { body: element(), hidden: false, querySelector: get, querySelectorAll: () => [], addEventListener() {} };
  const storage = { getItem: () => null, setItem() {}, removeItem() {} };
  const precomputed = {
    schemaVersion: 1, generatedAt: new Date().toISOString(), windowEnd: null, fetchedAt: null, source: 'cached',
    metrics: { tracked: 42, pushes: 42, newToday: 7, weekKnown: 40, weeklyStars: 1234, lastUpdated: null },
    stats: { projects: 42 }, categories: [{ id: 'web', label: 'Web', count: 42 }],
    boards: {
      surge: [{ days: 7, field: 'weekAdded', limit: 30, windowEnd: null,
        coverage: { eligible: 1, candidates: 1, pending: 0, accelerating: 0 },
        projects: [{ fullName: 'pre/a', name: 'a', stars: 5, availability: 'available' }] }],
      newGrowth: [], yearly: [], opportunity: [],
    },
    business: [],
  };
  let release;
  const pendingLoad = new Promise((resolveLoad) => { release = resolveLoad; });
  const fetchStub = async (url) => String(url).includes('precomputed')
    ? { ok: true, json: async () => precomputed } : { ok: false, status: 404 };
  const context = vm.createContext({ ...data, ...business, ...pushes, document, window: {}, sessionStorage: storage, localStorage: storage,
    fetch: fetchStub, loadDashboardData: () => pendingLoad,
    fetchGitHubProjects: async () => { throw new Error('offline'); }, refreshStarActivity: async (_projects, cache) => cache,
    AbortController, setTimeout: (fn, ms) => setTimeout(fn, ms)?.unref?.() ?? 1, clearTimeout, setInterval: () => 1 });
  const running = vm.runInContext(`(async () => { ${source}\n })()`, context, { filename: 'app.js' });
  await nextTurn(); await nextTurn();
  assert.equal(get('#trackedCount').textContent, '42');
  assert.match(get('#surgeBoardTable').innerHTML, /pre\/a/);
  release(data.assembleSnapshot([{ fullName: 'saved/b', name: 'b', stars: 9, availability: 'available', fetchedAt: new Date().toISOString() }], {}));
  await running; await nextTurn();
  assert.equal(get('#trackedCount').textContent, '1');
  assert.doesNotMatch(get('#surgeBoardTable').innerHTML, /pre\/a/);
});

// 服务端精简模式：预计算首屏 + /api/boards + /api/directory，不下载 directory.json，也不进入全量模式。
function serverLiteHarness(precomputed, api) {
  const elements = new Map();
  const get = (selector) => { if (!elements.has(selector)) elements.set(selector, element()); return elements.get(selector); };
  const document = { body: element(), hidden: false, querySelector: get, querySelectorAll: () => [], addEventListener() {} };
  const storage = { getItem: () => null, setItem() {}, removeItem() {} };
  const requests = [];
  const state = { loadSaved: 0 };
  const fetchStub = async (url) => {
    const target = String(url);
    requests.push(target);
    const parsed = new URL(target, 'http://localhost');
    if (parsed.pathname.endsWith('/precomputed.json')) return { ok: true, json: async () => structuredClone(precomputed) };
    if (parsed.pathname.endsWith('/api/directory') || parsed.pathname.endsWith('/api/boards')) return api(parsed);
    if (parsed.pathname.endsWith('/directory.json')) {
      return { ok: true, json: async () => ({ schemaVersion: 1, generatedAt: precomputed.generatedAt, projects: [
        { fullName: 'file/lite', name: 'lite', stars: 5, availability: 'available', fetchedAt: new Date().toISOString() },
      ] }) };
    }
    return { ok: false, status: 404 };
  };
  const context = vm.createContext({ ...data, ...business, ...pushes, document, window: element(), sessionStorage: storage, localStorage: storage,
    fetch: fetchStub, loadDashboardData: async () => { state.loadSaved += 1; throw new Error('不应进入全量模式'); },
    fetchGitHubProjects: async () => { throw new Error('offline'); }, refreshStarActivity: async (_projects, cache) => cache,
    AbortController, setTimeout: (fn, ms) => setTimeout(fn, ms)?.unref?.() ?? 1, clearTimeout, setInterval: () => 1 });
  return { get, requests, state, context, ready: vm.runInContext(`(async () => { ${source}\n })()`, context, { filename: 'app.js' }) };
}

test('服务端精简模式只用接口渲染，目录分页与筛选改走 API', async () => {
  const nowIso = new Date().toISOString();
  const precomputed = {
    schemaVersion: 1, generatedAt: nowIso, windowEnd: null, fetchedAt: nowIso, source: 'cached',
    metrics: { tracked: 42, pushes: 42, newToday: 3, weekKnown: 40, weeklyStars: 1234, lastUpdated: nowIso },
    stats: { projects: 42 }, categories: [{ id: 'web', label: 'Web', count: 30 }],
    boards: {
      surge: [{ days: 7, field: 'weekAdded', limit: 30, windowEnd: null,
        coverage: { eligible: 1, candidates: 1, pending: 0, accelerating: 0 }, projects: [{ fullName: 'pre/a', name: 'a', stars: 5, availability: 'available' }] }],
      newGrowth: [], yearly: [], opportunity: [],
    },
    business: [],
  };
  const pageOne = { schemaVersion: 1, generatedAt: nowIso, windowEnd: null, total: 20, page: 1, pageSize: 15, pages: 2,
    projects: Array.from({ length: 15 }, (_, index) => ({ fullName: `dir/${index}`, name: `dir-${index}`, stars: 100 - index,
      availability: 'available', weekAdded: 10 - index, activityWindowEnd: null })) };
  const pageTwo = { ...pageOne, page: 2, projects: pageOne.projects.slice(0, 5).map((project, index) => ({ ...project, fullName: `dir/${15 + index}` })) };
  const boardsFor = (category, query) => ({
    schemaVersion: 1, generatedAt: precomputed.generatedAt, windowEnd: null,
    surgeBoards: [{ days: 7, field: 'weekAdded', limit: 30, windowEnd: null,
      coverage: { eligible: 2, candidates: 42, pending: 40, accelerating: 0 },
      projects: [{ fullName: `api/surge-${category}-${query || 'none'}`, name: 's', stars: 7, availability: 'available' },
        { fullName: 'api/surge-2', name: 's2', stars: 6, availability: 'available' }] }],
    newGrowthBoards: [{ days: 7, field: 'weekAdded', limit: 10, windowStart: null, windowEnd: null,
      coverage: { candidates: 2, eligible: 1, pending: 1, createdAtUnknown: 0, windowPending: 0 },
      projects: [{ fullName: 'api/new', name: 'n', stars: 4, availability: 'available' }] }],
    yearlyTop30: [{ year: new Date().getUTCFullYear(), projects: [{ fullName: 'api/year', name: 'y', stars: 3, availability: 'available' }], coverage: { candidates: 1, eligible: 1 } }],
    opportunity: [{ fullName: 'api/opp', name: 'o', stars: 2, availability: 'available', opportunityScore: 90 }],
    business: [{ id: 'ecommerce', label: '电商与零售', windowLabel: '2023-12-10', maintenanceLabel: '2024-12-10', count: 3, filteredCount: 2,
      projects: [{ fullName: 'api/biz-1', name: 'b1', stars: 2, availability: 'available', weekAdded: 1, activityWindowEnd: null },
        { fullName: 'api/biz-2', name: 'b2', stars: 1, availability: 'available', weekAdded: 1, activityWindowEnd: null }] }],
  });
  const harness = serverLiteHarness(precomputed, (parsed) => {
    if (parsed.pathname.endsWith('/api/directory')) {
      const page = Number(parsed.searchParams.get('page') || '1');
      return { ok: true, json: async () => ({ ...(page === 2 ? pageTwo : pageOne), generatedAt: precomputed.generatedAt }) };
    }
    return { ok: true, json: async () => boardsFor(parsed.searchParams.get('category') || 'all', parsed.searchParams.get('query') || '') };
  });
  await harness.ready; await nextTurn();
  const { get, requests, state, context } = harness;
  assert.equal(state.loadSaved, 0, '服务端精简模式不得调用 loadDashboardData');
  assert.ok(!requests.some(url => url.includes('directory.json')), '不得下载 directory.json');
  assert.equal(context.window.githubPulse.getMode(), 'server-lite');
  assert.equal(rowCount(get('#repositoryTable').innerHTML), 15);
  assert.equal(get('#pageStatus').textContent, '第 1 / 2 页');
  assert.ok(get('#repositoryTable').innerHTML.includes('dir/0'));
  assert.ok(get('#surgeBoardTable').innerHTML.includes('api/surge-all-none'));
  assert.ok(get('#newBoardTable').innerHTML.includes('api/new'));
  assert.ok(get('#yearlyBoard').innerHTML.includes('api/year'));
  assert.ok(get('#opportunityTable').innerHTML.includes('api/opp'));
  assert.ok(get('#businessTable').innerHTML.includes('api/biz-1'));
  assert.equal(get('#trackedCount').textContent, '42');
  assert.match(get('#dataStatus').textContent, /精简数据/);
  // 目录翻页只请求 /api/directory，并复用当前筛选。
  await get('#loadMore').emit('click'); await nextTurn();
  assert.equal(get('#pageStatus').textContent, '第 2 / 2 页');
  assert.equal(rowCount(get('#repositoryTable').innerHTML), 5);
  assert.ok(requests.some(url => url.includes('/api/directory') && url.includes('page=2')));
  // 领域筛选同时刷新目录与榜单/业务接口。
  const before = requests.length;
  await get('#categoryTabs').emit('click', { target: { closest: () => ({ dataset: { category: 'ai' } }) } });
  await nextTurn();
  const filterRequests = requests.slice(before);
  assert.ok(filterRequests.some(url => url.includes('/api/directory') && url.includes('category=ai')));
  assert.ok(filterRequests.some(url => url.includes('/api/boards') && url.includes('category=ai')));
  assert.ok(get('#surgeBoardTable').innerHTML.includes('api/surge-ai-none'));
  // 搜索（防抖）同样刷新两个接口。
  get('#searchInput').value = 'star';
  await get('#searchInput').emit('input');
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.ok(requests.some(url => url.includes('/api/boards') && url.includes('query=star')));
  // 采集状态轮询只在有新发布版本时更新榜单，同时沿用正在查看的第 2 页和搜索词。
  await get('#loadMore').emit('click'); await nextTurn();
  const oldRequests = requests.length;
  await context.window.emit('pulse:published', { detail: nowIso });
  assert.equal(requests.length, oldRequests);
  precomputed.generatedAt = new Date(Date.parse(nowIso) + 30000).toISOString();
  precomputed.metrics.weekKnown = 41;
  await context.window.emit('pulse:published', { detail: precomputed.generatedAt });
  await nextTurn();
  assert.match(get('#growthCoverage').textContent, /41 \/ 42/);
  assert.equal(get('#pageStatus').textContent, '第 2 / 2 页');
  assert.ok(requests.slice(oldRequests).some(url => url.includes('page=2') && url.includes('category=ai') && url.includes('query=star')));
  assert.ok(get('#surgeBoardTable').innerHTML.includes('api/surge-ai-star'));
});

// 目录与榜单由同一目录文件生成，首屏文件单独替换。分别控制三份响应抵达时的版本。
async function publicationHarness({ staleFirstBoard = false } = {}) {
  const start = Date.now() - 60000;
  const stamp = version => new Date(start + version * 1000).toISOString();
  const precomputed = { schemaVersion: 1, boards: {}, metrics: {} };
  const revisions = { directory: 1, boards: 1 };
  function versions(snapshot, directory = snapshot, boards = snapshot) {
    precomputed.generatedAt = stamp(snapshot);
    precomputed.metrics.tracked = snapshot;
    Object.assign(revisions, { directory, boards });
  }
  versions(1);
  let delay;
  const ui = serverLiteHarness(precomputed, async url => {
    const directory = url.pathname === '/api/directory';
    const version = directory ? revisions.directory : staleFirstBoard ? 0 : revisions.boards;
    if (!directory) staleFirstBoard = false;
    const common = { schemaVersion: 1, generatedAt: stamp(version) };
    const projects = [{ fullName: 'test/release-' + version, stars: 10, availability: 'available' }];
    if (directory) return Response.json({ ...common, total: 1, page: 1, pageSize: 15, pages: 1, projects });
    if (delay) { const wait = delay; delay = null; await wait; }
    if (version === null) return { ok: false, status: 503 };
    return Response.json({ ...common, surgeBoards: [], newGrowthBoards: [], yearlyTop30: [], business: [], opportunity: projects });
  });
  await ui.ready;
  const timers = [];
  ui.context.setTimeout = callback => timers.push(callback);
  const publish = async version => {
    await ui.context.window.emit('pulse:published', { detail: stamp(version) });
    await nextTurn();
  };
  const expectVersion = version => {
    assert.equal(ui.get('#trackedCount').textContent, String(version));
    for (const selector of ['#repositoryTable', '#opportunityTable']) {
      assert.ok(ui.get(selector).innerHTML.includes('test/release-' + version), selector);
    }
  };
  return { ...ui, timers, versions, publish, expectVersion, delayBoards(wait) { delay = wait; } };
}

test('首次加载遇到旧榜单会重取整组，筛选跨版本时不提前切换目录或榜单', async () => {
  const { context, get, requests, timers, versions, expectVersion } = await publicationHarness({ staleFirstBoard: true });
  assert.equal(context.window.githubPulse.getMode(), 'server-lite');
  expectVersion(1);
  assert.equal(requests.filter(url => url.includes('precomputed.json')).length, 2);
  versions(2);
  await get('#categoryTabs').emit('click', { target: { closest: () => ({ dataset: { category: 'ai' } }) } });
  await nextTurn();
  expectVersion(1);
  timers.shift()();
  await nextTurn();
  expectVersion(2);
  assert.ok(requests.filter(url => url.includes('/api/boards')).at(-1).includes('category=ai'));
});

test('发布过程中的混合版本保留旧页面，短暂重试后一次替换首屏、目录和榜单', async () => {
  const { versions, publish, expectVersion, timers } = await publicationHarness();
  expectVersion(1);
  versions(2, 2, 1);
  await publish(2);
  expectVersion(1);
  assert.equal(timers.length, 1);
  versions(2);
  timers.shift()();
  await nextTurn();
  expectVersion(2);

  versions(3, 2, 3);
  await publish(3);
  expectVersion(2);
  versions(2, 3, 3);
  timers.shift()();
  await nextTurn();
  expectVersion(2);
  assert.equal(timers.length, 0, '持续错位等待下一次监控轮询，避免无限重试');
  versions(3);
  await publish(3);
  expectVersion(3);
  versions(4, 4, null);
  await publish(4);
  expectVersion(3);
  versions(4);
  timers.shift()();
  await nextTurn();
  expectVersion(4);
});

test('较新发布抢先完成时，旧的延迟响应和待执行重试均不能回写页面', async () => {
  const { versions, publish, expectVersion, timers, delayBoards, requests } = await publicationHarness();
  versions(2);
  await publish(3);
  expectVersion(1); // 三份同版但落后于通知。
  let release;
  delayBoards(new Promise(resolve => { release = resolve; }));
  versions(3);
  await publish(3);
  versions(4);
  await publish(4);
  expectVersion(4);
  const count = requests.length;
  release();
  timers.shift()();
  await nextTurn();
  expectVersion(4);
  assert.equal(requests.length, count);
});

test('扩展菜单分别展示年度总星榜、商机研究和每日更新，更新明细按需加载且可重试', async () => {
  const generatedAt = new Date().toISOString();
  const precomputed = {
    schemaVersion: 1, generatedAt,
    metrics: { tracked: 42, pushes: 42, newToday: 42, weekKnown: 0, lastUpdated: generatedAt },
    boards: { surge: [], newGrowth: [], yearly: [], opportunity: [] },
  };
  const projects = Array.from({ length: 42 }, (_, i) => ({
    fullName: `demo/project-${i}`, stars: i, pushedAt: generatedAt, activityPushedAt: generatedAt, availability: 'available',
  }));
  let failNext = true;
  const { get, requests, context, ready } = serverLiteHarness(precomputed, url => {
    if (url.pathname === '/api/boards') return Response.json({
      schemaVersion: 1, surgeBoards: [], newGrowthBoards: [], yearlyTop30: [], opportunity: [], business: [],
    });
    const page = Number(url.searchParams.get('page'));
    const pageSize = Number(url.searchParams.get('pageSize'));
    const sort = url.searchParams.get('sort');
    if (sort === 'recent' && page === 2 && failNext) { failNext = false; return { ok: false }; }
    return Response.json({
      schemaVersion: 1, generatedAt, page, pageSize, sort, date: url.searchParams.get('date'), pages: Math.ceil(projects.length / pageSize),
      total: projects.length, projects: projects.slice((page - 1) * pageSize, page * pageSize),
    });
  });
  await ready;
  const pages = ['surging', 'rankings', 'directory', 'business', 'livecommerce', 'overview', 'yearly', 'opportunity', 'activity'];
  const go = async view => {
    context.window.location = { hash: '#' + view };
    await context.window.emit('hashchange');
    await nextTurn();
    assert.deepEqual(pages.filter(id => !get('#' + id).hidden), [view]);
    assert.equal(get('#translateButton').hidden, view !== 'directory');
    assert.equal(get('#categories').hidden, ['overview', 'business', 'livecommerce'].includes(view));
  };
  await go('directory');
  await get('#loadMore').emit('click');
  assert.equal(get('#pageStatus').textContent, '第 2 / 3 页');
  for (const view of ['business', 'livecommerce', 'overview', 'rankings', 'surging', 'yearly', 'opportunity']) await go(view);
  context.window.history = { replaceState: (_state, _title, hash) => { context.window.location.hash = hash; } };
  context.window.location.hash = '#more';
  await context.window.emit('hashchange');
  assert.equal(context.window.location.hash, '#yearly');
  assert.deepEqual(pages.filter(id => !get('#' + id).hidden), ['yearly']);
  assert.equal(get('#boardHeading').textContent, '年度总星榜');
  assert.equal(get('#viewGroup').textContent, '扩展');
  assert.equal(requests.some(url => url.includes('sort=recent')), false);
  await go('activity');
  const rows = () => rowCount(get('#activityList').innerHTML);
  assert.deepEqual([...get('#activityTabs').innerHTML.matchAll(/data-date="([^"]+)"/g)].map(m => m[1]), pushes.pushDates());
  assert.ok(requests.at(-1).includes('date=' + pushes.pushDates()[0]));
  assert.equal(rows(), 5);
  await get('#activityExpand').emit('click');
  assert.equal(rows(), 35);
  await get('#activityExpand').emit('click');
  assert.equal(get('#activityExpand').textContent, '重试');
  assert.equal(rows(), 35);
  await get('#activityExpand').emit('click');
  assert.equal(rows(), 42);
  await go('directory');
  assert.equal(get('#pageStatus').textContent, '第 2 / 3 页');
  await go('opportunity');
  assert.equal(get('#boardHeading').textContent, '商机研究');
  await go('activity');
  assert.equal(rows(), 42);
  await get('#activityExpand').emit('click');
  assert.equal(rows(), 5);
});

test('每日更新快速切日时慢请求不能覆盖新日期，换天自动收起且空日不混入其他日期', async () => {
  const generatedAt = new Date().toISOString();
  const [today, yesterday, earlier, emptyDay] = pushes.pushDates();
  const precomputed = { schemaVersion: 1, generatedAt, windowEnd: null, metrics: { tracked: 1 },
    categories: [], boards: { surge: [], newGrowth: [], yearly: [], opportunity: [] }, business: [] };
  let release;
  const { ready, get, context } = serverLiteHarness(precomputed, async url => {
    if (url.pathname === '/api/boards') return Response.json({
      schemaVersion: 1, surgeBoards: [], newGrowthBoards: [], yearlyTop30: [], opportunity: [], business: [],
    });
    const date = url.searchParams.get('date');
    if (date === yesterday) await new Promise(resolve => { release = resolve; });
    const projects = date === emptyDay ? [] : Array.from({ length: 8 }, (_, i) => ({
      fullName: `demo/${date || 'directory'}-${i}`, stars: 1, availability: 'available', pushedAt: generatedAt,
      activityPushedAt: date + 'T00:00:00+08:00',
    }));
    return Response.json({ schemaVersion: 1, generatedAt, page: 1, pageSize: 35, pages: 1, sort: 'recent',
      date, projects, total: projects.length });
  });
  await ready;
  context.window.location = { hash: '#activity' };
  await context.window.emit('hashchange');
  await nextTurn();
  const list = get('#activityList');
  const choose = date => get('#activityTabs').emit('click', { target: { closest: () => ({ dataset: { date } }) } });
  const renderedDates = () => Array.from(list.innerHTML.matchAll(/data-pushed-at="([^"]+)"/g), match => match[1].slice(0, 10));
  assert.deepEqual(renderedDates(), Array(5).fill(today));
  await get('#activityExpand').emit('click');
  assert.equal(rowCount(list.innerHTML), 8);
  const slow = choose(yesterday);
  assert.equal(rowCount(list.innerHTML), 0);
  await choose(earlier);
  release();
  await slow;
  assert.equal(rowCount(list.innerHTML), 5);
  assert.deepEqual(renderedDates(), Array(5).fill(earlier));
  await choose(emptyDay);
  assert.equal(rowCount(list.innerHTML), 0);
  assert.ok(list.innerHTML.includes(emptyDay));
  assert.equal(get('#activityExpand').hidden, true);
});

test('每日更新跨北京零点时跟随今天，手动选中历史日期后保留选择', async () => {
  const [today, yesterday, earlier] = pushes.pushDates();
  const midnight = Date.parse(today + 'T00:00:00+08:00');
  let time = midnight - 1;
  const fixture = fixtures();
  const project = fixture.projects[0];
  project.pushedAt = project.fetchedAt = new Date(time).toISOString();
  project.pushHistory = [new Date(time - 86400000).toISOString()];
  const ui = await startApp({ ...fixture, browser: {
    window: { location: { hash: '#activity' } }, pushDates: () => pushes.pushDates(time),
  } });
  const active = () => ui.get('#activityTabs').innerHTML.match(/class="category-tab active" data-date="([^"]+)"/)?.[1];
  assert.equal(active(), yesterday);
  assert.equal(rowCount(ui.get('#activityList').innerHTML), 1);
  time = midnight;
  await ui.document.emit('visibilitychange');
  assert.equal(active(), today);
  assert.equal(rowCount(ui.get('#activityList').innerHTML), 0);
  await ui.get('#activityTabs').emit('click', { target: { closest: () => ({ dataset: { date: earlier } }) } });
  assert.equal(rowCount(ui.get('#activityList').innerHTML), 1);
  time += 86400000;
  await ui.document.emit('visibilitychange');
  assert.equal(active(), earlier);
  time += 6 * 86400000;
  await ui.document.emit('visibilitychange');
  assert.equal(active(), pushes.pushDates(time)[0]);
});

test('接口不可用时回退目录文件精简模式', async () => {
  const nowIso = new Date().toISOString();
  const precomputed = {
    schemaVersion: 1, generatedAt: nowIso, windowEnd: null, fetchedAt: nowIso, source: 'cached',
    metrics: { tracked: 42, pushes: 42, newToday: 3, weekKnown: 40, weeklyStars: 1234, lastUpdated: nowIso },
    stats: { projects: 42 }, categories: [], boards: { surge: [], newGrowth: [], yearly: [], opportunity: [] }, business: [],
  };
  const harness = serverLiteHarness(precomputed, () => ({ ok: false, status: 404 }));
  await harness.ready; await nextTurn();
  const { get, requests, state, context } = harness;
  assert.equal(state.loadSaved, 0, '目录文件可用时不应进入全量模式');
  assert.equal(context.window.githubPulse.getMode(), 'lite');
  assert.ok(requests.some(url => url.includes('directory/index.json')), '目录索引缺失时先尝试静态分块模式');
  assert.ok(requests.some(url => url.includes('directory.json')));
  assert.equal(rowCount(get('#repositoryTable').innerHTML), 1);
  assert.ok(get('#repositoryTable').innerHTML.includes('file/lite'));
});

// 静态分块精简模式：预计算 + 目录索引 + 按需块；接口不可用、也不下载 directory.json。
function staticLiteHarness({ precomputed, index, chunks }) {
  const elements = new Map();
  const get = (selector) => { if (!elements.has(selector)) elements.set(selector, element()); return elements.get(selector); };
  const document = { body: element(), hidden: false, querySelector: get, querySelectorAll: () => [], addEventListener() {} };
  const storage = { getItem: () => null, setItem() {}, removeItem() {} };
  const requests = [];
  const chunkRequests = [];
  const idleCallbacks = [];
  const state = { loadSaved: 0 };
  const fetchStub = async (url) => {
    const target = String(url);
    requests.push(target);
    const { pathname } = new URL(target, 'http://localhost');
    if (pathname.endsWith('/precomputed.json')) return { ok: true, json: async () => structuredClone(precomputed) };
    if (pathname.endsWith('/api/directory') || pathname.endsWith('/api/boards')) return { ok: false, status: 404 };
    if (pathname.endsWith('/src/data/directory/index.json')) return { ok: true, json: async () => structuredClone(index) };
    const chunkName = pathname.split('/').pop();
    if (/^chunk-\d{3,}\.json$/.test(chunkName)) {
      chunkRequests.push(chunkName);
      return chunks[chunkName] ? { ok: true, json: async () => structuredClone(chunks[chunkName]) } : { ok: false, status: 404 };
    }
    // 故意让 directory.json 可用：静态分块模式一旦请求它，断言就会失败。
    if (pathname.endsWith('/directory.json')) {
      return { ok: true, json: async () => ({ schemaVersion: 1, generatedAt: precomputed.generatedAt, windowEnd: index.windowEnd, projects: [] }) };
    }
    return { ok: false, status: 404 };
  };
  const window = { requestIdleCallback: (callback) => { idleCallbacks.push(callback); return idleCallbacks.length; }, cancelIdleCallback: () => {} };
  const context = vm.createContext({ ...data, ...business, ...pushes, document, window, sessionStorage: storage, localStorage: storage,
    fetch: fetchStub, loadDashboardData: async () => { state.loadSaved += 1; throw new Error('不应进入全量模式'); },
    fetchGitHubProjects: async () => { throw new Error('offline'); }, refreshStarActivity: async (_projects, cache) => cache,
    AbortController, setTimeout: (fn, ms) => setTimeout(fn, ms)?.unref?.() ?? 1, clearTimeout, setInterval: () => 1 });
  return { get, requests, chunkRequests, idleCallbacks, state, context, ready: vm.runInContext(`(async () => { ${source}\n })()`, context, { filename: 'app.js' }) };
}

test('静态分块精简模式按需加载目录块，搜索补齐全部分块且不下载整份目录', async () => {
  const nowIso = new Date().toISOString();
  const windowEnd = new Date(Date.now() - 3600000).toISOString();
  // 40 个工程 / 每块 10 个：第 1 页跨块 0–1，第 2 页跨块 1–2，第 3 页跨块 3（与生产环境块大于页面时同理）。
  const directoryProjects = Array.from({ length: 40 }, (_, index) => ({
    fullName: `dir/${index}`, name: `dir-${index}`, description: `Project ${index}`, language: 'JavaScript',
    category: index >= 38 ? 'ai' : 'web', availability: 'available', stars: 100 + index,
    weekAdded: 1000 - index, activityWindowEnd: windowEnd, fetchedAt: nowIso,
  }));
  const CHUNK_SIZE = 10;
  const metadata = (chunkIndex) => {
    const items = directoryProjects.slice(chunkIndex * CHUNK_SIZE, (chunkIndex + 1) * CHUNK_SIZE);
    return { path: `chunk-${String(chunkIndex).padStart(3, '0')}.json`, count: items.length, first: items[0].fullName, last: items.at(-1).fullName };
  };
  const index = {
    schemaVersion: 1, generatedAt: nowIso, windowEnd, total: directoryProjects.length, chunkSize: CHUNK_SIZE, projectFields: [],
    chunks: [metadata(0), metadata(1), metadata(2), metadata(3)],
  };
  const chunks = {};
  // 直接按块边界切片，块内顺序就是全局顺序。
  for (const [position, chunk] of index.chunks.entries()) {
    chunks[chunk.path] = directoryProjects.slice(position * CHUNK_SIZE, position * CHUNK_SIZE + chunk.count);
  }
  const precomputed = {
    schemaVersion: 1, generatedAt: nowIso, windowEnd, fetchedAt: nowIso, source: 'cached',
    metrics: { tracked: 40, pushes: 40, newToday: 2, weekKnown: 40, weeklyStars: 500, lastUpdated: nowIso },
    stats: { projects: 40 }, categories: [{ id: 'web', label: 'Web', count: 38 }, { id: 'ai', label: 'AI', count: 2 }],
    boards: {
      surge: [{ days: 7, field: 'weekAdded', limit: 30, windowEnd, coverage: { eligible: 1, candidates: 1, pending: 0, accelerating: 0 },
        projects: [{ fullName: 'pre/a', name: 'a', stars: 5, availability: 'available', weekAdded: 3, activityWindowEnd: windowEnd }] }],
      newGrowth: [], yearly: [], opportunity: [],
    },
    business: [{ id: 'ecommerce', label: '电商与零售', windowLabel: '2023-12-10', maintenanceLabel: '2024-12-10', count: 2,
      projects: [{ fullName: 'biz/1', name: 'b1', stars: 2, availability: 'available', weekAdded: 1, activityWindowEnd: windowEnd },
        { fullName: 'biz/2', name: 'b2', stars: 1, availability: 'available', weekAdded: 1, activityWindowEnd: windowEnd }] }],
  };
  const harness = staticLiteHarness({ precomputed, index, chunks });
  await harness.ready; await nextTurn();
  const { get, requests, chunkRequests, state, context, idleCallbacks } = harness;
  assert.equal(state.loadSaved, 0, '静态分块模式不得调用 loadDashboardData');
  assert.equal(context.window.githubPulse.getMode(), 'static-lite');
  assert.ok(!requests.some(url => /\/directory\.json$/.test(url)), '静态分块模式不得下载 directory.json');
  assert.ok(!requests.some(url => url.includes('github-snapshot.json')), '不得请求全量快照');
  // 首屏只取第 1 页需要的块：全局第 0–14 行横跨块 0 与 1。
  assert.deepEqual(chunkRequests, ['chunk-000.json', 'chunk-001.json'], '首屏按页取块，不整份下载');
  assert.equal(rowCount(get('#repositoryTable').innerHTML), 15);
  assert.ok(get('#repositoryTable').innerHTML.includes('dir/0'));
  assert.ok(!get('#repositoryTable').innerHTML.includes('dir/15<'));
  assert.equal(get('#pageStatus').textContent, '第 1 / 3 页');
  assert.equal(get('#browseCount').textContent, '1–15 / 40 个');
  assert.match(get('#dataStatus').textContent, /精简目录按块加载/);
  assert.ok(get('#surgeBoardTable').innerHTML.includes('pre/a'), '榜单仍来自全局预计算');
  assert.ok(get('#businessTable').innerHTML.includes('biz/1'), '业务面板仍来自全局预计算');
  assert.equal(get('#trackedCount').textContent, '40');
  assert.equal(idleCallbacks.length, 1, '首屏后安排后台补齐剩余块');

  // 翻页只请求目标页跨越的块（第 2 页横跨块 1–2，只需补 chunk-002）。
  await get('#loadMore').emit('click');
  assert.ok(chunkRequests.includes('chunk-002.json'));
  assert.equal(get('#pageStatus').textContent, '第 2 / 3 页');
  assert.equal(rowCount(get('#repositoryTable').innerHTML), 15);
  assert.ok(get('#repositoryTable').innerHTML.includes('dir/15'));
  assert.ok(get('#repositoryTable').innerHTML.includes('dir/29'));
  assert.ok(!get('#repositoryTable').innerHTML.includes('dir/14<'));

  // 第 3 页需要 chunk-003（已加载块 0–2 之外的最后一块）。
  await get('#loadMore').emit('click');
  assert.ok(chunkRequests.includes('chunk-003.json'));
  assert.equal(get('#pageStatus').textContent, '第 3 / 3 页');
  assert.equal(rowCount(get('#repositoryTable').innerHTML), 10);

  // 搜索补齐剩余块后，在客户端按原有规则筛选（只影响目录，榜单保持全局预计算）。
  get('#searchInput').value = 'dir/1';
  await get('#searchInput').emit('input');
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(rowCount(get('#repositoryTable').innerHTML), 11, 'dir/1 与 dir/10–dir/19 共 11 个');
  assert.ok(get('#repositoryTable').innerHTML.includes('dir/1<'));
  assert.ok(get('#repositoryTable').innerHTML.includes('dir/19'));
  assert.ok(!get('#repositoryTable').innerHTML.includes('dir/2<'));
  assert.equal(get('#pageStatus').textContent, '第 1 / 1 页');
  assert.equal(get('#browseCount').textContent, '1–11 / 11 个');

  // 领域筛选同样在已加载的全部分块上过滤，且只影响目录。
  get('#searchInput').value = '';
  await get('#categoryTabs').emit('click', { target: { closest: () => ({ dataset: { category: 'ai' } }) } });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(rowCount(get('#repositoryTable').innerHTML), 2);
  assert.ok(get('#repositoryTable').innerHTML.includes('dir/38'));
  assert.ok(get('#repositoryTable').innerHTML.includes('dir/39'));
  assert.ok(get('#surgeBoardTable').innerHTML.includes('pre/a'), '领域筛选不影响全局预计算榜单');
  assert.ok(!requests.some(url => /\/directory\.json$/.test(url)), '筛选也不下载 directory.json');
});

test('静态分块索引存在但块不可用时回退目录文件精简模式', async () => {
  const nowIso = new Date().toISOString();
  const precomputed = {
    schemaVersion: 1, generatedAt: nowIso, windowEnd: null, fetchedAt: nowIso, source: 'cached',
    metrics: { tracked: 0, pushes: 0, newToday: null, weekKnown: 0, weeklyStars: null, lastUpdated: null },
    stats: { projects: 0 }, categories: [], boards: { surge: [], newGrowth: [], yearly: [], opportunity: [] }, business: [],
  };
  const index = {
    schemaVersion: 1, generatedAt: nowIso, windowEnd: null, total: 3, chunkSize: 2, projectFields: [],
    chunks: [{ path: 'chunk-000.json', count: 2, first: 'lost/0', last: 'lost/1' }, { path: 'chunk-001.json', count: 1, first: 'lost/2', last: 'lost/2' }],
  };
  const harness = staticLiteHarness({ precomputed, index, chunks: {} });
  await harness.ready; await nextTurn();
  const { requests, context } = harness;
  assert.equal(context.window.githubPulse.getMode(), 'lite', '块不可用时回退目录文件精简模式');
  assert.ok(requests.some(url => url.includes('directory/index.json')));
  assert.ok(requests.some(url => url.includes('directory/chunk-000.json')));
  assert.ok(requests.some(url => /\/directory\.json$/.test(url)));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { projectId } from '../scripts/readme-service.mjs';

// 只替换子进程的时钟和所有外发请求，服务、调度、模型额度和磁盘缓存均使用实际实现。
const preload = `
  import { appendFileSync } from 'node:fs';
  const Clock = Date;
  const offset = new Clock(2026, 11, 27, 15).getTime() - Clock.now();
  globalThis.Date = class extends Clock {
    constructor(...args) { super(...(args.length ? args : [Clock.now() + offset])); }
    static now() { return Clock.now() + offset; }
  };
  globalThis.fetch = async input => {
    const url = new URL(input);
    appendFileSync('calls.txt', url.hostname + '\\n');
    if (url.hostname === 'raw.githubusercontent.com' || url.hostname === 'api.github.com') {
      if (url.pathname.includes('/demo/no-readme/')) return new Response(null, { status: 404 });
      return new Response('# Manual\\n\\n一个把 Markdown 文档整理成离线手册的工具，支持自动生成目录和全文搜索。');
    }
    if (url.hostname === 'api.deepseek.com') {
      const content = JSON.stringify({ purpose: '制作可搜索的离线手册。', features: ['生成目录', '全文搜索'], scenarios: ['编写使用说明'] });
      return Response.json({ choices: [{ message: { content } }] });
    }
    throw new Error('未模拟的外部请求');
  };
`;

test('白天启动及同日每次发布都自动补齐四板块，复用缓存并遵守每日上限', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pulse-summary-schedule-'));
  let child;
  t.after(async () => {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  for (const [folder, suffix] of [['scripts', '.mjs'], ['src/data', '.js']]) {
    const source = new URL('../' + folder + '/', import.meta.url);
    mkdirSync(join(root, folder), { recursive: true });
    for (const name of readdirSync(source)) {
      if (name.endsWith(suffix)) copyFileSync(new URL(name, source), join(root, folder, name));
    }
  }
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  writeFileSync(join(root, 'mock.mjs'), preload);
  const windowEnd = '2026-12-27T00:00:00.000Z';
  const repo = (name, fields) => ({
    fullName: 'demo/' + name, name, availability: 'available', stars: 120,
    createdAt: '2026-10-01T00:00:00Z', pushedAt: '2026-12-26T00:00:00Z', ...fields,
  });
  const directory = join(root, 'src/data/directory.json');
  let revision = 0, generatedAt;
  function publish(projects) {
    generatedAt = new Date(Date.parse(windowEnd) + ++revision * 60000).toISOString();
    writeFileSync(directory + '.tmp', JSON.stringify({ schemaVersion: 1, generatedAt, windowEnd, projects }));
    renameSync(directory + '.tmp', directory);
  }
  const manual = repo('manual', { businessTags: ['livecommerce'] });
  publish([manual]);

  child = spawn(process.execPath, ['--import', './mock.mjs', 'scripts/serve.mjs'], {
    cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { HOST: '127.0.0.1', PORT: '0', GITHUB_PULSE_DEEPSEEK: '1', DEEPSEEK_API_KEY: 'mock', GITHUB_PULSE_SUMMARY_BACKFILL: '1' },
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  await once(child, 'spawn');
  const cache = join(root, '.scratch/readme-summaries');
  const cached = project => join(cache, projectId(project) + '.json');
  const log = join(cache, 'backfill.jsonl');
  function events() {
    if (!existsSync(log)) return [];
    return readFileSync(log, 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line));
  }
  async function waitForRun({ added, generated, failed = 0, status = 'complete' }, projects) {
    if (projects) publish(projects);
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && child.exitCode === null) {
      const result = events().find(event => event.publishedAt === generatedAt || event.status === 'error');
      if (result) {
        assert.equal(result.status, status);
        assert.equal(result.day, '2026-12-27');
        assert.equal(result.at, new Date(result.at).toISOString());
        assert.equal(result.added, added);
        assert.equal(result.generated, generated);
        assert.equal(result.failed, failed);
        return { at: result.at, status, added, generated, failed };
      }
      await delay(40);
    }
    assert.fail('第 ' + revision + ' 次发布未自动补齐\n' + JSON.stringify(events()) + '\n' + output);
  }
  // 连续发布三版目录，直到补齐完成前不访问任何页面或接口。
  const first = await waitForRun({ added: null, generated: 1 });
  assert.ok(events().some(event => event.status === 'enabled' && event.pid === child.pid));
  const saved = JSON.parse(readFileSync(cached(manual), 'utf8'));
  assert.equal(saved.summary.source, 'deepseek');
  assert.equal(saved.summary.purpose, '制作可搜索的离线手册。');
  const reviewed = repo('reviewed', { businessTags: ['ecommerce'] });
  writeFileSync(cached(reviewed), JSON.stringify({ summary: { purpose: '已校对的介绍。', source: 'reviewed' } }));
  const other = repo('other', { stars: 92000 });
  const additions = [
    repo('surge', { activityWindowEnd: windowEnd, weekAdded: 55, monthAdded: 85 }),
    repo('new', { activityWindowEnd: windowEnd, createdAt: '2026-12-26T00:00:00Z', threeDayAdded: 20, weekAdded: 20 }),
    repo('retail', { businessTags: ['ecommerce'] }),
  ];
  const projects = [manual, reviewed, other, ...additions];
  // 新增按仓库去重，包含已校对的工程。跨榜的工程只补一次。
  const second = await waitForRun({ added: 4, generated: 3 }, projects);
  for (const project of additions) assert.ok(existsSync(cached(project)), project.fullName);
  assert.ok(!existsSync(cached(other)));
  assert.equal(JSON.parse(readFileSync(cached(reviewed), 'utf8')).summary.source, 'reviewed');
  const repeated = await waitForRun({ added: 0, generated: 0 }, projects);

  const origin = output.match(/GitHub Pulse: (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
  assert.ok(origin, output);
  const readStatus = async () => (await fetch(origin + '/api/collection-status')).json();
  const before = await readStatus();
  assert.deepEqual(before.summary.usage, { limit: 100, used: 4, remaining: 96, onDemand: 0, backfill: 4, classification: 0, unknown: 0 });
  assert.deepEqual(before.summary.coverage, { total: 6, covered: 5, missing: 1 });
  assert.deepEqual(before.summary.focus, { total: 5, covered: 5, missing: 0 });
  assert.deepEqual(before.summary.groups, {
    surge: { total: 2, covered: 2, missing: 0 },
    newGrowth: { total: 1, covered: 1, missing: 0 },
    ecommerce: { total: 2, covered: 2, missing: 0 },
    livecommerce: { total: 1, covered: 1, missing: 0 },
  });
  assert.deepEqual(before.summary.lastBackfill, repeated);
  assert.equal(before.summary.backfillMode, 'on-publication');
  assert.doesNotMatch(JSON.stringify(before.summary), /demo\/manual|离线手册|mock/);
  const response = await fetch(origin + '/api/readme-summary?repo=demo%2Fmanual', {
    headers: { 'x-pulse-summary': '1' }, redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), saved.summary);
  const after = await readStatus();
  assert.deepEqual(after.summary, before.summary);

  // 同一工程缺少 README，两个业务板块各有一个缺口，整轮只有一次失败。
  const noReadme = repo('no-readme', { businessTags: ['ecommerce', 'livecommerce'] });
  const incomplete = [...projects, noReadme];
  const failed = await waitForRun({ added: 1, generated: 0, failed: 1 }, incomplete);
  const { summary } = await readStatus();
  assert.deepEqual(summary.lastBackfill, failed);
  assert.deepEqual(summary.focus, { total: 6, covered: 5, missing: 1 });
  assert.deepEqual(summary.groups.ecommerce, { total: 3, covered: 2, missing: 1 });
  assert.deepEqual(summary.groups.livecommerce, { total: 2, covered: 1, missing: 1 });
  assert.deepEqual(summary.usage, before.summary.usage);

  // 模拟其余名额已被按需请求占满，再发布一个新的重点项目。
  const quota = join(cache, 'deepseek-quota', '2026-12-27');
  for (let i = 0; i < before.summary.usage.limit; i++) {
    const slot = join(quota, 'slot-' + i);
    if (!existsSync(slot)) writeFileSync(slot, 'onDemand');
  }
  const overflow = repo('overflow', { businessTags: ['livecommerce'] });
  const exhausted = await waitForRun({ added: 1, generated: 0, status: 'quota-used' }, [...incomplete, overflow]);
  const latest = await readStatus();
  assert.deepEqual(latest.summary.lastBackfill, exhausted);
  assert.deepEqual(latest.summary.groups.livecommerce, { total: 3, covered: 1, missing: 2 });
  assert.ok(!existsSync(cached(overflow)));

  // 历史按轮次倒序，名单顺序不限。首次没有对照基线，和后续确实没有新增分开表示。
  const readCalls = () => readFileSync(join(root, 'calls.txt'), 'utf8').trim().split('\n');
  const calls = readCalls();
  const historyResponse = await fetch(origin + '/api/summary-history', { redirect: 'error', signal: AbortSignal.timeout(5000) });
  assert.equal(historyResponse.status, 200);
  const history = await historyResponse.json();
  assert.doesNotMatch(JSON.stringify(history), /mock|Bearer|离线手册|Markdown|\.scratch|https?:|[a-f0-9]{64}/i);
  assert.equal(history.runs.length, 5);
  for (const { details } of history.runs) {
    details.added?.sort();
    details.generated?.sort();
  }
  const reason = history.runs[1].details.failed?.[0]?.reason;
  assert.match(reason, /README/i);
  assert.match(reason, /\p{Script=Han}/u);
  const names = rows => rows.map(row => row.fullName).sort();
  assert.deepEqual(history, { runs: [
    { ...exhausted, details: { added: [overflow.fullName], generated: [], failed: [] } },
    { ...failed, details: { added: [noReadme.fullName], generated: [], failed: [{ fullName: noReadme.fullName, reason }] } },
    { ...repeated, details: { added: [], generated: [], failed: [] } },
    { ...second, details: { added: names([reviewed, ...additions]), generated: names(additions), failed: [] } },
    { ...first, details: { added: null, generated: [manual.fullName], failed: [] } },
  ] });
  assert.deepEqual(readCalls(), calls, '读取历史不应请求 README 或模型');
  // 四份有效 README，加上缺失文档时 raw 和仓库接口分别返回的 404。
  assert.equal(calls.length, 10);
  assert.equal(calls.filter(host => /^(raw\.githubusercontent\.com|api\.github\.com)$/.test(host)).length, 6);
  assert.equal(calls.filter(host => host === 'api.deepseek.com').length, 4);
});

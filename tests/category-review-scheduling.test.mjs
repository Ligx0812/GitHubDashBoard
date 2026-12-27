import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CATEGORY_VERSION, README_CATEGORY_VERSION } from '../src/data/github-data.js';
import { writePrecomputed } from '../src/data/precompute.mjs';
import { cacheCategoryDocument } from '../scripts/category-documents.mjs';
import { projectId } from '../scripts/readme-service.mjs';
import { prioritizedProjects } from '../scripts/summary-priority.mjs';

const evidence = 'a beautiful open source role playing game for everyone';
const start = new Date(2026, 11, 27, 18).getTime();
const manual = {
  githubId: 101, fullName: 'demo/manual', name: 'manual', availability: 'available', stars: 120,
  createdAt: '2026-10-01T00:00:00Z', pushedAt: '2026-12-26T00:00:00Z', fetchedAt: '2026-12-27T00:00:00Z',
  topics: ['ecommerce', 'live-commerce'], description: 'An e-commerce platform for online stores.',
};
function candidate(githubId, name) {
  const { createdAt, pushedAt, fetchedAt, availability } = manual;
  return {
    fullName: 'demo/' + name, name, githubId, createdAt, pushedAt, fetchedAt, availability, stars: 500,
    categoryVersion: CATEGORY_VERSION, category: 'uncategorized', categoryTags: [],
    readmeCategory: {
      version: README_CATEGORY_VERSION, githubId, createdAt, pushedAt, status: 'unclear',
      checkedAt: '2026-12-27T01:00:00Z', retryAt: '2027-01-10T01:00:00Z',
    },
  };
}

// 子进程仅使用模拟时钟和模拟外发请求。分类调用时摘要缓存必须已经落盘。
const preload = `
  import { appendFileSync, existsSync } from 'node:fs';
  const Clock = Date, offset = ${start} - Clock.now();
  globalThis.Date = class extends Clock {
    constructor(...args) { super(...(args.length ? args : [Clock.now() + offset])); }
    static now() { return Clock.now() + offset; }
  };
  const record = value => appendFileSync('calls.txt', value + '\\n');
  const evidence = ${JSON.stringify(evidence)};
  globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    if (url.hostname === 'raw.githubusercontent.com' || url.hostname === 'api.github.com') {
      record('readme ' + url.pathname.split('/demo/')[1]?.split('/')[0]);
      return new Response('# Manual\\n\\n为电商运营人员生成可搜索的离线手册，支持自动生成目录和全文检索。');
    }
    if (url.hostname === 'api.deepseek.com') {
      const { messages } = JSON.parse(options.body);
      const { fullName, readme } = JSON.parse(messages[1].content);
      const review = messages[0].content.includes('confidence');
      if (review && !existsSync('.scratch/readme-summaries/${projectId(manual)}.json')) record('summary not saved');
      if (review && !readme.includes(evidence)) record('missing evidence');
      record((review ? 'classification ' : 'summary ') + fullName);
      const content = JSON.stringify(review ? { category: 'gaming', confidence: 0.98, evidence }
        : { purpose: '制作电商运营手册。', features: ['生成目录', '全文检索'], scenarios: ['编写手册'] });
      return Response.json({ choices: [{ message: { content } }] });
    }
    record('unexpected request');
    throw new Error('未模拟的外发请求');
  };
`;

test('常驻服务先补齐重点摘要，再用剩余名额复核分类，重新发布不重复处理', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pulse-review-schedule-'));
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
  for (const folder of ['scripts', 'src/data']) {
    const source = new URL('../' + folder + '/', import.meta.url);
    mkdirSync(join(root, folder), { recursive: true });
    for (const file of readdirSync(source)) {
      if (file.endsWith('.mjs') || (folder === 'src/data' && file.endsWith('.js'))) {
        copyFileSync(new URL(file, source), join(root, folder, file));
      }
    }
  }
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  writeFileSync(join(root, 'mock.mjs'), preload);
  const data = join(root, 'src/data');
  const cache = join(root, '.scratch/readme-summaries');
  const log = join(cache, 'backfill.jsonl');
  const read = file => JSON.parse(readFileSync(join(data, file), 'utf8'));
  const snapshot = join(data, 'github-snapshot.json');
  const publish = now => writePrecomputed({ root, source: 'json', now });
  const aurora = candidate(102, 'aurora');
  writeFileSync(snapshot, JSON.stringify({ projects: [manual, aurora] }));
  for (const file of ['star-history.json', 'star-activity.json']) writeFileSync(join(data, file), '{}');
  await cacheCategoryDocument(root, aurora, '# Aurora\n\n' + evidence);
  await publish(start - 60000);
  const initial = read('directory.json');
  const focus = prioritizedProjects(initial);
  assert.deepEqual(focus.map(p => p.fullName), [manual.fullName]);
  assert.deepEqual(focus[0].businessTags, ['ecommerce', 'livecommerce']);
  assert.equal(initial.projects.find(p => p.fullName === aurora.fullName).categoryReviewPending, true);

  child = spawn(process.execPath, ['--import', './mock.mjs', 'scripts/serve.mjs'], {
    cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      HOST: '127.0.0.1', PORT: '0', GITHUB_PULSE_DASHBOARD_QUOTA: '0',
      GITHUB_PULSE_DEEPSEEK: '1', DEEPSEEK_API_KEY: 'mock',
      GITHUB_PULSE_SUMMARY_BACKFILL: '1', GITHUB_PULSE_CATEGORY_BACKFILL: '1',
    },
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  await once(child, 'spawn');
  const calls = () => existsSync(join(root, 'calls.txt')) ? readFileSync(join(root, 'calls.txt'), 'utf8').trim().split('\n') : [];
  const events = () => existsSync(log) ? readFileSync(log, 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line)) : [];
  async function waitFor(label, check) {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && child.exitCode === null) {
      const result = check();
      if (result) return result;
      await delay(40);
    }
    assert.fail(label + '\n' + JSON.stringify({ calls: calls(), events: events() }) + '\n' + output);
  }

  // 不先访问页面，等待服务自主完成首次摘要、分类和目录发布。
  await waitFor('未发布复核结果', () => existsSync(join(data, 'readme-category-runs.json'))
    && !existsSync(join(data, '.category-review.lock'))
    && read('directory.json').projects.some(p => p.fullName === aurora.fullName && p.category === 'gaming'));
  const expected = ['readme manual', 'summary demo/manual', 'classification demo/aurora'];
  assert.deepEqual(calls(), expected);
  const origin = output.match(/GitHub Pulse: (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
  assert.ok(origin, output);
  async function get(path) {
    const response = await fetch(origin + path, { redirect: 'error', signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200);
    return response.json();
  }
  const classified = await get('/api/directory?category=gaming');
  assert.deepEqual(classified.projects.map(p => p.fullName), [aurora.fullName]);
  assert.equal(classified.projects[0].categorySource, 'readme');
  assert.ok(!classified.projects[0].categoryReviewPending);
  const { runs } = await get('/api/category-history');
  assert.equal(runs.length, 1);
  assert.equal(runs[0].engine, 'deepseek');
  assert.equal(runs[0].classified, 1);
  assert.equal(runs[0].items[0].fullName, aurora.fullName);
  assert.ok(!JSON.stringify(runs).includes(evidence));
  const first = await get('/api/collection-status');
  assert.equal(first.summary.day, '2026-12-27');
  assert.deepEqual(first.summary.focus, { total: 1, covered: 1, missing: 0 });
  assert.deepEqual(first.summary.usage, { limit: 100, used: 2, remaining: 98, backfill: 1, classification: 1, onDemand: 0, unknown: 0 });
  assert.equal(first.classification.modelPending, 0);

  // 同一天再次发布相同工程，等待调度实际处理该版本再检查用量。
  await publish(start + 60000);
  const repeated = await waitFor('未处理再发布的目录', () =>
    events().find(row => row.publishedAt === new Date(start + 60000).toISOString()));
  assert.equal(repeated.generated, 0);
  assert.deepEqual(calls(), expected);
  assert.deepEqual((await get('/api/category-history')).runs, runs);
  assert.deepEqual((await get('/api/collection-status')).summary.usage, first.summary.usage);

  // 只剩一个名额时，新入榜工程的摘要优先，分类保留待复核标记。
  const quota = join(cache, 'deepseek-quota', '2026-12-27');
  for (let i = 0, added = 0; i < 100 && added < 97; i++) {
    const slot = join(quota, 'slot-' + i);
    if (!existsSync(slot)) { writeFileSync(slot, 'onDemand'); added++; }
  }
  const later = candidate(104, 'borealis');
  const updated = read('github-snapshot.json');
  updated.projects.push({ ...manual, githubId: 103, fullName: 'demo/next', name: 'next' }, later);
  writeFileSync(snapshot, JSON.stringify(updated));
  await cacheCategoryDocument(root, later, evidence);
  await publish(start + 120000);
  const final = await waitFor('未使用最后一个摘要名额', () =>
    events().find(row => row.publishedAt === new Date(start + 120000).toISOString()));
  assert.equal(final.status, 'quota-used');
  assert.equal(final.generated, 1);
  const after = await get('/api/collection-status');
  assert.equal(after.classification.modelPending, 1);
  assert.deepEqual(after.summary.usage, { limit: 100, used: 100, remaining: 0, backfill: 2, classification: 1, onDemand: 97, unknown: 0 });
  assert.deepEqual((await get('/api/category-history')).runs, runs);
  assert.deepEqual(calls(), [...expected, 'readme next', 'summary demo/next']);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateDeepSeekSummary, readDailyQuota, readDailyUsage } from '../scripts/deepseek-summary.mjs';
import { createSummaryService, projectId } from '../scripts/readme-service.mjs';
import { createBackfillTick } from '../scripts/summary-backfill.mjs';
import { createSummaryStatus } from '../scripts/summary-status.mjs';

const day = '2026-12-27';
const repo = (name, stars = 10) => ({ name, fullName: 'example/' + name, availability: 'available', stars,
  businessTags: ['ecommerce'], createdAt: '2026-01-01', pushedAt: '2026-12-01' });
const document = '这是一个离线文档检索工具。';
const result = { purpose: '从本地文档检索资料。', features: ['离线搜索'], scenarios: ['查阅手册'] };
const noDetails = { generated: [], failed: [] };

async function fixture(t) {
  const cacheDir = await mkdtemp(join(tmpdir(), 'pulse-fill-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  const calls = [], reads = [];
  const options = {
    cacheDir, getKey: () => 'mock', now: () => new Date(2026, 11, 27, 23).getTime(),
    readme: async name => { reads.push(name); return document; },
    generate: params => generateDeepSeekSummary({ ...params, fetchImpl: async () => {
      calls.push(params.fullName);
      return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] });
    } }),
  };
  return { cacheDir, options, calls, reads };
}

test('白天启动即补齐，重复通知不重跑，同日新版本触发，额度耗尽后次日只处理最新榜单', async () => {
  let time = new Date(2026, 11, 27, 9);
  let version = 1;
  const attempts = [];
  const tick = createBackfillTick({ now: () => time, loadEntry: async () => ({ version, value: version }),
    run: async (date, value) => {
      attempts.push([date, value]);
      return { status: value === 2 ? 'quota-used' : 'complete' };
    } });
  await Promise.all([tick(), tick(), tick()]);
  await tick();
  assert.deepEqual(attempts, [[day, 1]]);
  version++;
  await tick();
  version++;
  time = new Date(2026, 11, 27, 23);
  await tick();
  assert.deepEqual(attempts, [[day, 1], [day, 2]]);
  time = new Date(2026, 11, 28, 0, 1);
  await tick();
  await tick();
  assert.deepEqual(attempts, [[day, 1], [day, 2], ['2026-12-28', 3]]);
});

test('发布中再次更新时串行合并通知，不漏掉最新版本', async () => {
  let version = 1;
  const attempts = [];
  const tick = createBackfillTick({ loadEntry: async () => ({ version, value: version }),
    run: async (_, value) => {
      attempts.push(value);
      if (value === 1) {
        version = 2;
        await tick();
        version = 3;
        await tick();
        assert.deepEqual(attempts, [1]);
      }
      return { status: 'complete' };
    } });
  await tick();
  assert.deepEqual(attempts, [1, 3]);
});

test('读 README 期间换榜，掉榜工程不付费，立即补新入榜工程', async t => {
  const { options, calls, cacheDir } = await fixture(t);
  const old = repo('leaving'), current = repo('new');
  let entry = { version: 1, value: { projects: [old] } };
  const service = createSummaryService({ ...options, readme: async name => {
    if (name === old.fullName) entry = { version: 2, value: { projects: [current] } };
    return document;
  } });
  const batches = [];
  const tick = createBackfillTick({ now: () => new Date(options.now()), loadEntry: () => entry,
    run: async (date, directory, isCurrent) => {
      const batch = await service.backfill(date, () => directory, isCurrent);
      batches.push([batch.status, batch.generated, batch.failed]);
      assert.deepEqual(batch.details, directory.projects[0] === old ? noDetails : { generated: [current.fullName], failed: [] });
      return batch;
    } });
  await tick();
  assert.deepEqual(batches, [['superseded', 0, 0], ['complete', 1, 0]]);
  assert.deepEqual(calls, [current.fullName]);
  assert.deepEqual(await readDailyUsage(cacheDir, day), {
    limit: 100, used: 1, remaining: 99, onDemand: 0, backfill: 1, classification: 0, unknown: 0,
  });
});

test('临时故障只重试缺口，同一版本退避，新发布立即检查，读取失败不标记为完成', async t => {
  const { options, calls, reads } = await fixture(t);
  const first = repo('first'), second = repo('second');
  let time = options.now(), version = 0;
  const service = createSummaryService({ ...options, now: () => time, readme: async name => {
    const doc = await options.readme(name);
    if (name === second.fullName && version === 1) throw new Error('offline');
    return doc;
  } });
  const tick = createBackfillTick({ now: () => new Date(time), loadEntry: () => {
    if (!version) throw new Error('no directory');
    return { version, value: { projects: [first, second] } };
  }, run: (date, directory, isCurrent) => service.backfill(date, () => directory, isCurrent) });
  await assert.rejects(tick(), /no directory/);
  version = 1;
  await tick();
  time += 30000;
  await tick();
  assert.deepEqual(reads, [first.fullName, second.fullName]);
  time += 30000;
  await tick();
  assert.deepEqual(reads, [first.fullName, second.fullName, second.fullName]);
  version = 2;
  await tick();
  assert.deepEqual(calls, [first.fullName, second.fullName]);
});

test('只补目标内的缺口，跳过已有中文、空文档、重复项目与榜外高星工程', async t => {
  const { options, calls, reads } = await fixture(t);
  const cached = repo('cached', 900), empty = repo('empty', 800);
  const earlier = createSummaryService({ ...options, getKey: () => '',
    readme: async name => name === empty.fullName ? '' : document });
  assert.equal((await earlier(cached)).purpose, document);
  assert.equal((await earlier(empty)).source, 'empty');
  const low = repo('low', 15), high = repo('high', 240);
  const outsider = { ...repo('popular', 100000), businessTags: [] };
  const directory = () => ({ projects: [outsider, low, { ...cached, pushedAt: '2026-12-27' }, empty, high, high] });
  const service = createSummaryService(options);
  const batch = await service.backfill(day, directory);
  assert.equal(batch.generated, 2);
  assert.equal(batch.failed, 0);
  assert.deepEqual(batch.details, { generated: [high.fullName, low.fullName], failed: [] });
  assert.deepEqual(calls, [high.fullName, low.fullName]);
  assert.deepEqual(reads, calls);
  assert.equal((await service(high)).source, 'deepseek');
  const repeated = await createSummaryService(options).backfill(day, directory);
  assert.equal(repeated.generated, 0);
  assert.equal(repeated.failed, 0);
  assert.deepEqual(repeated.details, noDetails);
  assert.equal(reads.length, 2);
});

test('使用调度传入的目标顺序，读取失败和无 README 各记一次，已缓存空文档不重复计失败', async t => {
  const { options, calls, reads } = await fixture(t);
  const targets = [repo('missing', 1), repo('empty', 2), repo('valid', 3)];
  const service = createSummaryService({ ...options, readme: async name => {
    const text = await options.readme(name);
    if (name === targets[0].fullName) throw new Error('https://invalid.example/private-readme');
    return name === targets[1].fullName ? '' : text;
  } });
  const noLoad = () => assert.fail('已有目标名单时不应再次读取目录');
  const batch = await service.backfill(day, noLoad, undefined, targets);
  assert.deepEqual(batch, { day, generated: 1, failed: 2, skipped: 0, unavailable: 2, status: 'paused',
    details: { generated: [targets[2].fullName], failed: [
      { fullName: targets[0].fullName, reason: 'readme_fetch' },
      { fullName: targets[1].fullName, reason: 'readme_empty' },
    ] } });
  assert.deepEqual(reads, targets.map(project => project.fullName));
  assert.deepEqual(calls, [targets[2].fullName]);
  const repeat = await service.backfill(day, noLoad, undefined, targets.slice(1));
  assert.deepEqual(repeat, { day, generated: 0, failed: 0, skipped: 2, unavailable: 0, status: 'complete', details: noDetails });
  assert.equal((await service.backfill(day, noLoad, undefined, [])).generated, 0);
});

test('后台检查缺口后前台抢先生成，在途共享与命中刚写入的缓存都不算后台生成', async t => {
  const { options, calls } = await fixture(t);
  const service = createSummaryService(options);
  for (const mode of ['pending', 'cached']) {
    const project = repo(mode);
    let foreground;
    const batch = await service.backfill(day, () => ({ projects: [project] }), async () => {
      foreground ??= service(project);
      if (mode === 'cached') await foreground;
      return true;
    });
    assert.equal((await foreground).source, 'deepseek');
    assert.equal(batch.generated, 0);
    assert.equal(batch.failed, 0);
    assert.deepEqual(batch.details, noDetails);
  }
  assert.deepEqual(calls, ['example/pending', 'example/cached']);
});

test('模型无效响应计失败，重启后当日已尝试的记录只跳过；未拿到名额不计失败', async t => {
  const { options } = await fixture(t);
  const directory = () => ({ projects: [repo('invalid')] });
  const invalid = createSummaryService({ ...options, generate: params => generateDeepSeekSummary({
    ...params, fetchImpl: async () => Response.json({ choices: [{ message: { content: '{}' } }] }),
  }) });
  const batch = await invalid.backfill(day, directory);
  assert.equal(batch.status, 'paused');
  assert.equal(batch.generated, 0);
  assert.equal(batch.failed, 1);
  assert.deepEqual(batch.details, { generated: [], failed: [{ fullName: 'example/invalid', reason: 'model_invalid' }] });
  const repeated = await createSummaryService(options).backfill(day, directory);
  assert.equal(repeated.skipped, 1);
  assert.equal(repeated.failed, 0);
  const denied = createSummaryService({ ...options, generate: async () => null });
  const unavailable = await denied.backfill(day, () => ({ projects: [repo('other')] }));
  assert.equal(unavailable.generated, 0);
  assert.equal(unavailable.failed, 0);
  assert.deepEqual(unavailable.details, noDetails);
});

test('失败明细只提供仓库名和固定原因，不透传模型、凭据、网址或异常字段', async t => {
  const { options } = await fixture(t);
  const privateText = 'https://invalid.example/test-only-key';
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => { warnings.push(args); });
  const cases = [
    ...[401, 402, 403, 429, 502, 400].map(status => [status === 502 ? 'model_5xx' : status === 400 ? 'model_http' : 'model_' + status,
      () => new Response(privateText, { status })]),
    ['model_network', () => { throw new Error(privateText); }],
    ['model_timeout', () => { throw new DOMException(privateText, 'TimeoutError'); }],
    ['model_invalid', () => Response.json({ choices: [{ message: { content: privateText } }] })],
    ['model_error', null],
  ];
  for (const [index, [reason, fetchImpl]] of cases.entries()) {
    const project = repo('check-' + index);
    const service = createSummaryService({ ...options, getKey: () => privateText, generate: async params => {
      if (!fetchImpl) throw Object.assign(new Error(privateText), { code: privateText, status: privateText });
      return generateDeepSeekSummary({ ...params, fetchImpl });
    } });
    const batch = await service.backfill(day, () => ({ projects: [project] }));
    assert.equal(batch.generated, 0);
    assert.equal(batch.failed, 1);
    assert.deepEqual(batch.details, { generated: [], failed: [{ fullName: project.fullName, reason }] });
    assert.doesNotMatch(JSON.stringify(batch), /invalid\.example|test-only-key/);
  }
  assert.doesNotMatch(JSON.stringify(warnings), /invalid\.example|test-only-key/);
  const badName = { ...repo('bad-name'), fullName: privateText };
  const ignored = await createSummaryService(options).backfill(day, () => ({ projects: [] }), undefined, [badName]);
  assert.equal(ignored.skipped, 1);
  assert.deepEqual(ignored.details, noDetails);
});

test('模型成功但缓存发布失败时只计一次失败', async t => {
  const { cacheDir, options, calls } = await fixture(t);
  const project = repo('cannot-save');
  const service = createSummaryService({ ...options, generate: async params => {
    const summary = await options.generate(params);
    // 在独立临时目录内制造同名文件夹，令最终的 rename 失败。
    await mkdir(join(cacheDir, projectId(project) + '.json'));
    return summary;
  } });
  const batch = await service.backfill(day, () => ({ projects: [project] }));
  assert.equal(batch.status, 'paused');
  assert.equal(batch.generated, 0);
  assert.equal(batch.failed, 1);
  assert.deepEqual(batch.details, { generated: [], failed: [{ fullName: project.fullName, reason: 'cache_write' }] });
  assert.deepEqual(calls, [project.fullName]);
});

test('发布时浏览请求在途，前台没有得到中文时后台可以继续补齐', async t => {
  const { options, calls } = await fixture(t);
  const project = repo('busy');
  let started, resume;
  const ready = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { resume = resolve; });
  const service = createSummaryService({ ...options, reserveFor: () => 100,
    extract: async () => { started(); await gate; return { purpose: '', source: 'extract' }; } });
  const foreground = service(project);
  await ready;
  const directory = () => ({ projects: [project] });
  assert.equal((await service.backfill(day, directory)).status, 'paused');
  resume();
  assert.equal((await foreground).purpose, '');
  assert.equal((await service.backfill(day, directory)).generated, 1);
  assert.deepEqual(calls, [project.fullName]);
});

test('其他服务迟到的免费提取结果不能覆盖本轮已生成的摘要', async t => {
  const { options, calls } = await fixture(t);
  const project = repo('shared');
  const background = createSummaryService(options);
  const viewer = createSummaryService({ ...options, getKey: () => '', extract: async () => {
    assert.equal((await background.backfill(day, () => ({ projects: [project] }))).generated, 1);
    return { purpose: document, source: 'extract' };
  } });
  assert.equal((await viewer(project)).source, 'deepseek');
  assert.equal((await createSummaryService(options)(project)).source, 'deepseek');
  assert.deepEqual(calls, [project.fullName]);
});

test('看板缺口决定预留，普通按需可免费提取，重点工程按需生成并减小缺口', async t => {
  const { cacheDir, options, calls } = await fixture(t);
  const projects = Array.from({ length: 100 }, (_, i) => repo('shop-' + i));
  const outside = { ...repo('other', 50000), businessTags: [] };
  const directory = { projects: [...projects, outside] };
  const status = createSummaryStatus({ cacheDir, loadDirectory: async () => directory, now: options.now });
  const service = createSummaryService({ ...options, reserveFor: status.reserveFor });
  assert.equal((await service(outside)).source, 'extract');
  assert.deepEqual(calls, []);
  assert.equal((await service(projects[0])).source, 'deepseek');
  assert.deepEqual(calls, [projects[0].fullName]);
  const state = await status(true);
  assert.deepEqual(state.focus, { total: 100, covered: 1, missing: 99 });
  assert.deepEqual(state.coverage, { total: 101, covered: 2, missing: 99 });
  assert.equal(state.usage.remaining, 99);
});

test('按需已用 97 个名额，浏览和后台同时处理同一仓库并争用余量，总计最多 100', async t => {
  const { cacheDir, options, calls, reads } = await fixture(t);
  const service = createSummaryService(options);
  for (let i = 0; i < 97; i++) await service(repo('seen-' + i));
  let release, started;
  const ready = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const first = repo('highest', 1000);
  const shared = createSummaryService({ ...options, readme: async name => {
    if (name === first.fullName) { started(); await gate; }
    return options.readme(name);
  } });
  const batch = shared.backfill(day, () => ({ projects: [first, ...Array.from({ length: 20 }, (_, i) => repo('more-' + i))] }));
  await ready;
  const foreground = shared(first);
  await Promise.all([shared(repo('ui-1')), shared(repo('ui-2'))]);
  release();
  assert.equal((await foreground).source, 'deepseek');
  const completed = await batch;
  assert.equal(completed.status, 'quota-used');
  assert.equal(completed.generated, 1);
  assert.equal(completed.failed, 0);
  assert.deepEqual(completed.details, { generated: [first.fullName], failed: [] });
  assert.equal(calls.length, 100);
  assert.equal(new Set(calls).size, 100);
  assert.equal(reads.length, 100);
  assert.equal((await readDailyQuota(cacheDir, day)).remaining, 0);
  assert.deepEqual(await readDailyUsage(cacheDir, day), { limit: 100, used: 100, remaining: 0, onDemand: 99, backfill: 1, classification: 0, unknown: 0 });
  const restarted = createSummaryService(options);
  const exhausted = await restarted.backfill(day, () => assert.fail('额度已满不应扫描目录'));
  assert.equal(exhausted.status, 'quota-used');
  assert.equal(exhausted.generated, 0);
  assert.equal(exhausted.failed, 0);
  assert.deepEqual(exhausted.details, noDetails);
  assert.equal((await restarted(repo('new-page'))).source, 'extract');
  assert.equal(calls.length, 100);
});

test('读取 README 时跨午夜，不申请次日额度，不再读取下一个工程', async t => {
  const { cacheDir, options, calls, reads } = await fixture(t);
  let time = new Date(2026, 11, 27, 23, 59, 59);
  const service = createSummaryService({ ...options, now: () => time.getTime(), readme: async name => {
    time = new Date(2026, 11, 28, 0, 0, 1);
    return options.readme(name);
  } });
  const batch = await service.backfill(day, () => ({ projects: [repo('first'), repo('second')] }));
  assert.equal(batch.status, 'day-ended');
  assert.equal(batch.generated, 0);
  assert.equal(batch.failed, 0);
  assert.deepEqual(batch.details, noDetails);
  assert.deepEqual(calls, []);
  assert.deepEqual(reads, ['example/first']);
  assert.deepEqual(await readdir(cacheDir), []);
});

test('无密钥、模型故障时停止后台任务，避免继续抓取 README 和触发免费翻译', async t => {
  const { options, reads } = await fixture(t);
  const noKey = createSummaryService({ ...options, getKey: () => '' });
  const paused = await noKey.backfill(day, () => assert.fail('不应读目录'));
  assert.equal(paused.status, 'paused');
  assert.equal(paused.failed, 0);
  assert.deepEqual(paused.details, noDetails);
  let translated = 0;
  const offline = createSummaryService({ ...options,
    generate: async () => { throw Object.assign(new Error('offline'), { status: 401 }); },
    extract: async () => { translated++; return result; },
  });
  const batch = await offline.backfill(day, () => ({ projects: [repo('one'), repo('two')] }));
  assert.equal(batch.status, 'paused');
  assert.equal(batch.generated, 0);
  assert.equal(batch.failed, 1);
  assert.deepEqual(batch.details, { generated: [], failed: [{ fullName: 'example/one', reason: 'model_401' }] });
  assert.equal(reads.length, 1);
  assert.equal(translated, 0);
});

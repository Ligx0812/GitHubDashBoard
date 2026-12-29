import test from 'node:test';
import assert from 'node:assert/strict';
import { renderCollection, startCollectionMonitor } from '../src/data/collection-monitor.js';

const NOW = Date.parse('2026-12-27T07:00:20Z');
const current = { schemaVersion: 1, state: 'running', asOf: new Date(NOW).toISOString(), target: '2026-12-27T00:00:00Z',
  available: 13740, pending: 7676, completed: 6064, cooldown: 41, checkedAt: '2026-12-27T07:00:00Z',
  quota: { remaining: 2985, limit: 5000, resetAt: '2026-12-27T08:00:33Z', source: 'live' },
  publishedAt: '2026-12-27T06:59:00Z', next: { at: '2026-12-27T08:45:00Z', kind: 'recovery' } };
function monitor() {
  const elements = {};
  const root = { dataset: {}, querySelector(id) {
    return elements[id] ??= { textContent: '', setAttribute(name, value) { this[name] = value; } };
  } };
  return { root, text: name => root.querySelector('#collection' + name).textContent };
}

const summary = {
  day: '2026-12-27', resetAt: '2026-12-27T16:00:00Z', backfillMode: 'on-publication',
  usage: { limit: 100, remaining: 83, used: 17, onDemand: 17, backfill: 0, unknown: 0 },
  coverage: { total: 13740, covered: 31, missing: 13709 },
};

const metadata = {
  cutoff: '2026-12-26T16:00:00Z', available: 13740, completed: 10305, pending: 3435,
  priorityRequired: 120, priorityPending: 24,
};

test('全目录基础信息与增星历史独立统计，重点工程仅作为待更新数的补充', () => {
  const { root, text } = monitor();
  const field = name => root.querySelector('#metadata' + name);
  const show = data => renderCollection(root, { ...current, metadata: data }, NOW);
  show(metadata);
  assert.equal(text('Percent'), '44.1%');
  assert.equal(text('Pending'), '7,676');
  assert.equal(field('Percent').textContent, '75.0%');
  assert.equal(field('Count').textContent, '10,305 / 13,740');
  assert.equal(field('Pending').textContent, '3,435');
  assert.equal(field('Bar').value, 75);
  assert.match(field('Bar')['aria-valuetext'], /已更新 10305 个，共 13740 个，待更新 3435 个/);
  assert.match(field('Detail').textContent, /重点 24 个/);
  show({ ...metadata, completed: 13739, pending: 1 });
  assert.equal(field('Percent').textContent, '99.9%');
  assert.doesNotMatch(field('Detail').textContent, /重点/);
  show({ ...metadata, completed: 13740, pending: 0, priorityPending: 0 });
  assert.equal(field('Percent').textContent, '100.0%');
  assert.equal(field('Pending').textContent, '0');
  assert.equal(field('Detail').textContent, '全部已更新');
  show({ ...metadata, available: 0, completed: 0, pending: 0 });
  assert.equal(field('Percent').textContent, '—');
  assert.equal(field('Detail').textContent, '暂无可用工程');
  for (const invalid of [null, { ...metadata, cutoff: current.target }, { ...metadata, pending: 0 },
    { ...metadata, completed: -1, pending: 13741 }]) {
    show(invalid);
    assert.equal(field('Percent').textContent, '—');
    assert.equal(field('Count').textContent, '');
    assert.equal(field('Pending').textContent, '—');
    assert.equal(field('Bar').value, 0);
    assert.equal(field('Detail').textContent, '暂无当日记录');
    assert.equal(text('Pending'), '7,676');
  }
});

test('基础信息复用采集轮询，断网时按北京时间零点清除旧值，08:00 仅增星换日', async () => {
  const { root, text } = monitor();
  const field = name => root.querySelector('#metadata' + name).textContent;
  let tick, calls = 0, clock = NOW, next = metadata;
  await startCollectionMonitor(root, { page: { addEventListener() {} }, now: () => clock,
    interval(callback) { tick = callback; },
    fetchImpl: async url => {
      calls++;
      if (!next || url !== './api/collection-status') return new Response('', { status: 503 });
      return Response.json({ ...current, asOf: new Date(clock).toISOString(), metadata: next });
    } });
  assert.equal(calls, 1);
  assert.equal(field('Percent'), '75.0%');
  next = null;
  clock = Date.parse('2026-12-27T16:00:00Z');
  await tick();
  assert.equal(field('Percent'), '—');
  assert.equal(text('Percent'), '44.1%');
  next = { ...metadata, cutoff: new Date(clock).toISOString(), completed: 0, pending: 13740 };
  await tick();
  assert.equal(field('Percent'), '0.0%');
  assert.equal(field('Pending'), '13,740');
  assert.equal(calls, 3);
  next = null;
  clock = Date.parse('2026-12-28T00:00:00Z');
  await tick();
  assert.equal(text('Percent'), '—');
  assert.equal(field('Pending'), '13,740');
  assert.equal(field('Detail'), '上次记录');
});

test('摘要与增星进度共用一次轮询，自动补齐后同步更新名额和当前目录缺口', async () => {
  const { root } = monitor();
  const field = name => root.querySelector('#summary' + name);
  let tick, calls = 0, next = summary;
  await startCollectionMonitor(root, { page: { addEventListener() {} }, now: () => NOW,
    interval(fn, ms) { assert.equal(ms, 30000); tick = fn; },
    fetchImpl: async url => {
      assert.equal(url, './api/collection-status');
      calls++;
      return Response.json({ ...current, summary: next });
    } });
  assert.equal(field('Remaining').textContent, '83');
  assert.equal(field('Limit').textContent, '/ 100');
  assert.equal(field('Bar').value, 83);
  assert.equal(field('Reset').textContent, '00:00 重置');
  assert.equal(field('OnDemand').textContent, '17');
  assert.equal(field('Backfill').textContent, '0');
  assert.equal(field('Classification').textContent, '0');
  assert.equal(field('Schedule').textContent, '榜单更新后补齐');
  assert.equal(field('Missing').textContent, '13,709');
  assert.match(field('Coverage').textContent, /31 \/ 13,740/);
  next = { ...summary, usage: { ...summary.usage, remaining: 0, used: 100, backfill: 83 },
    coverage: { total: 13740, covered: 114, missing: 13626 } };
  await tick();
  assert.equal(calls, 2);
  assert.equal(field('Remaining').textContent, '0');
  assert.equal(field('Backfill').textContent, '83');
  assert.equal(field('Missing').textContent, '13,626');
  assert.match(field('Schedule').textContent, /用完/);
});

test('按需摘要、自动摘要和分类复核共享今日额度，旧记录或无效用量不会混入余额', () => {
  const { root } = monitor();
  const field = name => root.querySelector('#summary' + name);
  const draw = usage => renderCollection(root, { ...current, summary: { ...summary, usage } }, NOW);
  const usage = { limit: 100, onDemand: 17, backfill: 52, classification: 28, unknown: 1, used: 98, remaining: 2 };
  draw(usage);
  const totals = () => ['OnDemand', 'Backfill', 'Classification', 'Remaining'].map(k => field(k).textContent);
  assert.deepEqual(totals(), ['17', '52', '28', '2']);
  assert.equal(field('Bar').value, 2);
  assert.match(field('Bar')['aria-valuetext'], /共享额度 100 次.*中文摘要优先/);
  assert.match(field('Detail').textContent, /1 个来源未记录/);
  draw({ ...usage, classification: 30, used: 100, remaining: 0 });
  assert.equal(root.dataset.summary, 'empty');
  assert.deepEqual(totals(), ['17', '52', '30', '0']);
  for (const classification of [null, -1, 27, 28.5]) {
    draw({ ...usage, classification });
    assert.deepEqual(totals(), ['—', '—', '—', '—']);
    assert.equal(field('Missing').textContent, '13,709');
  }
  draw(summary.usage);
  assert.deepEqual(totals(), ['17', '0', '0', '83']);
});

test('分类随概览轮询更新，区分本轮进度、上轮结果及当前目录的覆盖率', async () => {
  const { root } = monitor();
  const field = key => root.querySelector('#category' + key);
  const last = { at: '2026-12-27T06:55:00Z', planned: 5, attempted: 5, classified: 2, failed: 1, missing: 1, unclear: 1 };
  const active = { planned: 4, attempted: 2, classified: 1, failed: 0, missing: 0, unclear: 1 };
  let next = { coverage: { total: 1000, covered: 945, missing: 55, byReadme: 20 }, lastBackfill: last, active };
  let tick;
  await startCollectionMonitor(root, { page: { addEventListener() {} }, now: () => NOW,
    interval(fn, ms) { assert.equal(ms, 30000); tick = fn; },
    fetchImpl: async url => {
      assert.equal(url, './api/collection-status');
      return next ? Response.json({ ...current, classification: next }) : new Response('', { status: 503 });
    } });
  assert.equal(field('Rate').textContent, '94.50%');
  assert.equal(field('Count').textContent, '945 / 1,000');
  assert.equal(field('Missing').textContent, '55');
  assert.equal(field('Bar').value, 945);
  assert.equal(field('Bar').max, 1000);
  assert.equal(field('Progress').textContent, '规则补齐中 2 / 4');
  assert.equal(field('RunEngine').textContent, '规则分类');
  assert.equal(field('FailedLabel').textContent, '读取失败');
  assert.equal(field('ModelPending').hidden, true);
  assert.equal(field('BatchBar').value, 2);
  assert.equal(field('BatchBar').hidden, false);
  assert.match(field('ActiveCounts').textContent, /本轮成功 1 · 读取失败 0/);
  assert.equal(field('RunTime').textContent, '今天 14:55:00');
  assert.deepEqual(['Classified', 'Failed', 'NoDocument', 'Unclear'].map(k => field(k).textContent), ['2','1','1','1']);
  next = null;
  await tick();
  assert.equal(field('Source').textContent, '上次记录');
  assert.equal(field('BatchBar').hidden, true);
  assert.equal(field('ActiveCounts').hidden, true);
  assert.equal(field('Missing').textContent, '55');
  next = { coverage: { total: 1000, covered: 948, missing: 52, byReadme: 23 },
    lastBackfill: { ...active, attempted: 4, classified: 3, at: '2026-12-27T07:00:00Z' } };
  await tick();
  assert.equal(field('Missing').textContent, '52');
  assert.equal(field('ReadmeCount').textContent, 'README 已补齐 23 个');
  assert.equal(field('Progress').textContent, '已处理 4 / 4');
  assert.equal(field('RunTime').textContent, '今天 15:00:00');
  assert.equal(field('Classified').textContent, '3');
  assert.equal(field('Failed').textContent, '0');
  assert.equal(field('BatchBar').hidden, true);
});

test('AI 待复核数属于未分类工程，本轮和上轮分别标识规则与 DeepSeek 的处理结果', () => {
  const { root } = monitor();
  const field = name => root.querySelector('#category' + name);
  const coverage = { total: 1600, covered: 360, missing: 1240 };
  const rules = { at: current.asOf, planned: 5, attempted: 5, classified: 2, failed: 1, missing: 1, unclear: 1 };
  const model = { ...rules, engine: 'deepseek' };
  const draw = (modelPending, lastBackfill, active) => renderCollection(root, {
    ...current, classification: { coverage, modelPending, lastBackfill, active },
  }, NOW);
  draw(1024, model, rules);
  assert.equal(field('ModelPending').textContent, '待 AI 复核 1,024 个');
  assert.equal(field('ModelPending').hidden, false);
  assert.equal(field('RunEngine').textContent, 'DeepSeek 复核');
  assert.equal(field('FailedLabel').textContent, '处理失败');
  assert.equal(field('UnclearLabel').textContent, '尚未确定');
  assert.match(field('ActiveCounts').textContent, /读取失败 1/);
  draw(0, rules, model);
  assert.match(field('ModelPending').textContent, /复核 0 个/);
  assert.equal(field('RunEngine').textContent, '规则分类');
  assert.equal(field('FailedLabel').textContent, '读取失败');
  assert.equal(field('UnclearLabel').textContent, '依据不足');
  assert.equal(field('Progress').textContent, 'DeepSeek 复核中 5 / 5');
  assert.match(field('ActiveCounts').textContent, /成功 2 · 处理失败 1 · 缺少文档 1 · 尚未确定 1/);
  for (const pending of [null, -1, 1241]) {
    draw(pending);
    assert.equal(field('ModelPending').hidden, true);
    assert.equal(field('ModelPending').textContent, '');
    assert.equal(field('RunEngine').textContent, '');
  }
});

test('空目录、无记录、无效数量和仅剩一项不会误报分类完成', () => {
  const { root } = monitor();
  const field = name => root.querySelector('#category' + name).textContent;
  const draw = coverage => renderCollection(root, { ...current, classification: { coverage } }, NOW);
  draw({ total: 0, covered: 0, missing: 0 });
  assert.equal(field('Rate'), '—');
  assert.equal(field('Missing'), '0');
  assert.equal(field('RunTime'), '暂无记录');
  assert.equal(field('Failed'), '—');
  draw({ total: 30, covered: 29, missing: 0 });
  assert.equal(field('Missing'), '—');
  draw({ total: 50000, covered: 49999, missing: 1 });
  assert.equal(field('Rate'), '99.99%');
  draw({ total: 50000, covered: 50000, missing: 0 });
  assert.equal(field('Rate'), '100.00%');
});

test('重点板块已补齐时显示零缺口，全目录未覆盖数单独展示', () => {
  const { root } = monitor();
  const field = name => root.querySelector('#summary' + name).textContent;
  renderCollection(root, { ...current, summary: { ...summary, focus: { total: 120, covered: 120, missing: 0 } } }, NOW);
  assert.match(field('Scope'), /重点板块/);
  assert.equal(field('Missing'), '0');
  assert.match(field('Coverage'), /120 \/ 120/);
  assert.match(field('Detail'), /全目录缺 13,709/);
  assert.equal(field('Schedule'), '榜单更新后补齐');
  renderCollection(root, { ...current, summary: { ...summary, backfillMode: null } }, NOW);
  assert.equal(field('Schedule'), '未启用自动补齐');
});

test('看板每轮刷新四板块覆盖和同一次自动补齐结果，去重汇总不累加板块人数', async () => {
  const { root } = monitor();
  const field = name => root.querySelector('#summary' + name);
  const counts = (total, covered) => ({ total, covered, missing: total - covered });
  let next = { ...summary, focus: counts(120, 117),
    groups: { surge: counts(38, 38), newGrowth: counts(44, 42), ecommerce: counts(38, 36), livecommerce: counts(12, 11) },
    lastBackfill: { at: '2026-12-27T06:55:02Z', status: 'paused', added: 4, generated: 6, failed: 1 } };
  let tick;
  await startCollectionMonitor(root, { page: { addEventListener() {} }, now: () => NOW,
    interval(fn, ms) { assert.equal(ms, 30000); tick = fn; },
    fetchImpl: async () => Response.json({ ...current, summary: next }) });
  assert.equal(field('Missing').textContent, '3');
  assert.equal(field('SurgeRate').textContent, '100%');
  assert.equal(field('NewGrowthRate').textContent, '95.5%');
  assert.equal(field('EcommerceCount').textContent, '已有 36 / 38');
  assert.equal(field('LivecommerceMissing').textContent, '待补 1');
  assert.equal(field('LivecommerceBar').max, 12);
  assert.equal(field('LivecommerceBar').value, 11);
  assert.equal(field('RunTime').textContent, '今天 14:55:02');
  assert.equal(field('RunState').textContent, '已暂停');
  assert.equal(field('Added').textContent, '4');
  assert.equal(field('Generated').textContent, '6');
  assert.equal(field('Failed').textContent, '1');
  next = { ...next, groups: { ...next.groups, livecommerce: counts(12, 12) },
    lastBackfill: { at: '2026-12-27T07:00:01Z', status: 'complete', added: 0, generated: 1, failed: 0 } };
  await tick();
  assert.equal(field('LivecommerceRate').textContent, '100%');
  assert.equal(field('LivecommerceMissing').textContent, '待补 0');
  assert.equal(field('RunTime').textContent, '今天 15:00:01');
  assert.equal(field('RunState').textContent, '');
  assert.equal(field('Added').textContent, '0');
  assert.equal(field('Generated').textContent, '1');
  assert.equal(field('Failed').textContent, '0');
});

test('空板块、未记录数字、跨日及离线不显示虚假覆盖和补齐结果', () => {
  const { root } = monitor();
  const field = name => root.querySelector('#summary' + name).textContent;
  const data = { ...current, state: 'offline', summary: { ...summary,
    groups: { surge: { total: 0, covered: 0, missing: 0 }, newGrowth: { total: 3000, covered: 2999, missing: 1 },
      ecommerce: { total: 5, covered: 5, missing: 2 } },
    lastBackfill: { at: '2026-12-26T15:59:59Z', status: 'complete', added: null, generated: 0, failed: null } } };
  renderCollection(root, data, NOW);
  assert.equal(field('SurgeCount'), '暂无工程');
  assert.equal(field('SurgeRate'), '—');
  assert.equal(field('NewGrowthRate'), '99.9%');
  assert.equal(field('EcommerceRate'), '—');
  assert.equal(field('LivecommerceCount'), '暂无数据');
  assert.equal(field('RunTime'), '2026-12-26 23:59:59');
  assert.equal(field('Added'), '—');
  assert.equal(field('Generated'), '0');
  assert.equal(field('Failed'), '—');
  renderCollection(root, current, NOW);
  assert.equal(field('RunTime'), '暂无记录');
  assert.equal(field('Generated'), '—');
  assert.equal(field('NewGrowthRate'), '—');
});

test('摘要在本地午夜独立重置，离线时保留覆盖数并区分未知来源', () => {
  const { root, text } = monitor();
  const field = name => root.querySelector('#summary' + name).textContent;
  const data = { ...current, state: 'offline', summary: { ...summary, usage: { ...summary.usage, onDemand: 15, unknown: 2 } } };
  renderCollection(root, data, NOW);
  assert.match(field('Detail'), /2 个来源未记录/);
  assert.equal(field('Reset'), '上次记录');
  renderCollection(root, data, Date.parse(summary.resetAt));
  assert.equal(field('Remaining'), '—');
  assert.equal(field('OnDemand'), '—');
  assert.equal(field('Classification'), '—');
  assert.equal(field('Missing'), '13,709');
  assert.equal(text('Pending'), '7,676');
  renderCollection(root, { ...current, summary: { ...summary, coverage: null } }, NOW);
  assert.equal(field('Remaining'), '83');
  assert.equal(field('Missing'), '—');
});

test('进度、剩余工程、GitHub 核心额度和补采时间均按实际数值显示', () => {
  const { root, text } = monitor();
  renderCollection(root, current, NOW);
  assert.equal(text('State'), '采集中');
  assert.equal(text('Percent'), '44.1%');
  assert.equal(text('Count'), '6,064 / 13,740');
  assert.equal(text('Pending'), '7,676');
  assert.match(text('Detail'), /41/);
  assert.equal(text('Remaining'), '2,985');
  assert.equal(text('Limit'), '/ 5,000');
  assert.equal(text('Reset'), '16:00 重置');
  assert.equal(text('Next'), '16:45');
  assert.equal(text('Kind'), '补采');
  assert.equal(text('When'), '今天 · 北京时间');
  assert.match(root.querySelector('#collectionBar')['aria-valuetext'], /6064/);
  renderCollection(root, { ...current, next: { ...current.next, kind: 'discovery' } }, NOW);
  assert.equal(text('Kind'), '发现新工程');
});

test('零额度、过期额度与未知进度分开显示，无缺口才显示 100%', () => {
  const { root, text } = monitor();
  renderCollection(root, { ...current, pending: 1, completed: 13739, quota: { ...current.quota, remaining: 0 },
    next: { at: '2026-12-27T16:05:00Z', kind: 'regular' } }, NOW);
  assert.equal(text('Remaining'), '0');
  assert.equal(text('Percent'), '99.9%');
  assert.equal(text('When'), '明天 · 北京时间');
  renderCollection(root, { ...current, pending: 0, completed: 13740, cooldown: 0 }, NOW + 7200000);
  assert.equal(text('Remaining'), '—');
  assert.equal(text('Next'), '—');
  assert.equal(text('Pending'), '0');
  assert.equal(text('Percent'), '100.0%');
  renderCollection(root, null, NOW);
  assert.equal(text('Pending'), '—');
  assert.equal(text('Percent'), '—');
});

test('30 秒轮询、隐藏暂停、回到页面立即请求、并发去重，断网保留当日观测', async () => {
  const { root, text } = monitor();
  let clock = NOW, tick, onChange, release, calls = 0;
  const page = { hidden: false, addEventListener(name, fn) { assert.equal(name, 'visibilitychange'); onChange = fn; } };
  const publications = [];
  const ready = startCollectionMonitor(root, { page, now: () => clock,
    interval(fn, ms) { assert.equal(ms, 30000); tick = fn; },
    onPublication: date => publications.push(date),
    fetchImpl: async url => {
      calls++;
      if (calls === 1) await new Promise(resolve => { release = resolve; });
      if (calls > 2) throw new Error('offline');
      assert.equal(url, './api/collection-status');
      return Response.json({ ...current, pending: 7677 - calls, completed: 6063 + calls });
    } });
  await tick();
  assert.equal(calls, 1);
  release();
  await ready;
  assert.deepEqual(publications, [current.publishedAt]);
  page.hidden = true;
  await tick();
  assert.equal(calls, 1);
  page.hidden = false;
  await onChange();
  assert.equal(text('Pending'), '7,675');
  await tick();
  assert.equal(text('State'), '上次记录');
  assert.equal(text('Pending'), '7,675');
  assert.equal(text('Next'), '—');
  clock += 86400000;
  await tick();
  assert.equal(text('Pending'), '—');
});

test('静态站可使用同一统计日的状态快照，不把旧数据当作实时进度', async () => {
  const { root, text } = monitor();
  await startCollectionMonitor(root, { page: { addEventListener() {} }, now: () => NOW, interval() {},
    fetchImpl: async url => url.includes('/api/') ? new Response('', { status: 404 })
      : Response.json({ scheduler: { dailyState: { ...current, required: current.available, windowEnd: current.target,
        metadata: { total: 120, totalPending: 30, cutoff: metadata.cutoff, pending: 2, available: 8 } } } }) });
  assert.equal(text('State'), '上次记录');
  assert.equal(text('Pending'), '7,676');
  assert.equal(text('Next'), '—');
  assert.equal(root.querySelector('#metadataPercent').textContent, '75.0%');
  assert.match(text('Reset'), /缓存/);
});

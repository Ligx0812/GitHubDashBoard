import test from 'node:test';
import assert from 'node:assert/strict';
import { eligibleProjects, prioritizedProjects, summaryTargets } from '../scripts/summary-priority.mjs';

const windowEnd = '2026-10-11T00:00:00.000Z';
const before = days => new Date(Date.parse(windowEnd) - days * 86400000).toISOString();
const repo = (name, extra = {}) => Object.freeze({
  fullName: 'org/' + name, availability: 'available', createdAt: before(180), stars: 10,
  activityWindowEnd: windowEnd, ...extra,
});

const shop = (name, extra = {}) => repo(name, { businessTags: ['ecommerce'], pushedAt: before(1), ...extra });
const live = (name, extra = {}) => shop(name, { businessTags: ['livecommerce'], ...extra });

test('两个飙升榜、三个新建榜及两个业务区按名次轮流取工程，保留原目录对象', () => {
  const rank = i => [
    repo('surge-week-' + i, { weekAdded: 500 - i }),
    repo('surge-month-' + i, { monthAdded: 900 - i }),
    repo('new-3-' + i, { createdAt: before(3), threeDayAdded: 5 - i }),
    repo('new-7-' + i, { createdAt: before(7), weekAdded: 20 - i }),
    repo('new-30-' + i, { createdAt: before(30), monthAdded: 50 - i }),
    shop('shop-' + i, { stars: 120 - i }),
    live('live-' + i, { stars: 70 - i }),
  ];
  const expected = [...rank(1), ...rank(2)];
  const projects = Object.freeze(expected.slice().reverse());
  const result = prioritizedProjects({ windowEnd, generatedAt: before(-1), projects });
  assert.equal(result.length, expected.length);
  expected.forEach((row, i) => assert.equal(result[i], row));
});

test('只保留各榜实际名额，排除错日界、创建窗口外、名额外和仅总星高的项目', () => {
  const included = [
    ...Array.from({ length: 30 }, (_, i) => repo('surge-' + i, { weekAdded: 200 + i, monthAdded: 300 + i })),
    ...Array.from({ length: 10 }, (_, i) => repo('three-' + i, { createdAt: before(2), threeDayAdded: i + 1 })),
    ...Array.from({ length: 10 }, (_, i) => repo('week-' + i, { createdAt: before(4), weekAdded: i + 1 })),
    ...Array.from({ length: 30 }, (_, i) => repo('month-' + i, { createdAt: before(15), monthAdded: i + 1 })),
  ];
  const extra = repo('outside-all-five', { createdAt: before(1), threeDayAdded: 0, weekAdded: 0, monthAdded: 0 });
  const excluded = [extra, repo('yearly-only', { stars: 999999, opportunityScore: 100 }),
    repo('wrong-end', { activityWindowEnd: before(1), weekAdded: 800 }),
    repo('partial', { createdAt: windowEnd, threeDayAdded: 900 })];
  const projects = [...excluded, ...included];
  assert.deepEqual(new Set(prioritizedProjects({ projects })), new Set(included));
  assert.deepEqual(prioritizedProjects({ windowEnd, projects: excluded }), [extra], '零增星在榜内仍有效');
  assert.equal(eligibleProjects({ projects }).length, projects.length, '全目录指标仍覆盖榜外项目');
});

test('无历史时仍覆盖业务全部分页，按标签、创建及维护窗口筛选，支持传入当前时间', () => {
  const cold = { activityWindowEnd: null };
  const sales = Array.from({ length: 36 }, (_, i) => shop('seller-' + i, { ...cold, stars: 100 - i }));
  const stream = live('stream', cold);
  const edge = live('edge', { ...cold, createdAt: '2023-10-11', pushedAt: '2024-10-11', stars: 1 });
  const excluded = [
    shop('too-old', { ...cold, createdAt: before(1200) }), live('inactive', { ...cold, pushedAt: before(800) }),
    shop('unknown', { ...cold, pushedAt: null }), shop('other', { ...cold, businessTags: ['other'] }),
    shop('hidden', { ...cold, availability: 'unavailable' }), live('pending', { ...cold, availability: 'unverified' }),
    repo('unranked', { ...cold, weekAdded: 6000, stars: 800000 }),
  ];
  const directory = { windowEnd: null, generatedAt: windowEnd, projects: [edge, stream, ...excluded, ...sales.slice().reverse()] };
  assert.deepEqual(prioritizedProjects(directory), [sales[0], stream, sales[1], edge, ...sales.slice(2)]);
  assert.deepEqual(prioritizedProjects(directory, Date.parse(before(-1))), [sales[0], stream, ...sales.slice(1)]);
  assert.deepEqual(prioritizedProjects({ projects: [] }), []);
});

test('业务排序按本窗口周增星、总星、名称逐级比较，缺失和错日界排在零增星之后', () => {
  const surge = Array.from({ length: 30 }, (_, i) => repo('top-' + i, { weekAdded: 100 + i }));
  const business = [shop('best', { weekAdded: 5 }), shop('zero', { weekAdded: 0 }),
    shop('stale', { activityWindowEnd: before(1), weekAdded: 500, stars: 999 }),
    shop('a'), shop('b'), shop('unknown', { stars: null })];
  const projects = [...business.slice().reverse(), ...surge];
  assert.deepEqual(prioritizedProjects({ windowEnd, projects }).filter(p => p.businessTags), business);
});

test('同一工程跨五榜和两个业务区只保留一次，同名大小写变体复用首个有效目录对象', () => {
  const shared = shop('Shared', { businessTags: ['livecommerce', 'ecommerce'],
    createdAt: before(1), threeDayAdded: 9, weekAdded: 20, monthAdded: 80 });
  const week = repo('week', { weekAdded: 10 });
  const second = shop('retail'), stream = live('stream');
  const directory = { projects: [shop('SHARED', { availability: 'unverified' }),
    shared, week, second, stream, live('shared', { stars: 999 })] };
  const result = prioritizedProjects(directory);
  assert.deepEqual(result, [shared, week, second, stream]);
  assert.equal(result[0], shared);
  assert.deepEqual(eligibleProjects(directory), result);

  const targets = summaryTargets(directory);
  assert.deepEqual(targets.projects, result);
  assert.deepEqual(targets.groups, {
    surge: [shared, week], newGrowth: [shared], ecommerce: [shared, second], livecommerce: [shared, stream],
  });
  for (const rows of Object.values(targets.groups)) assert.equal(rows[0], shared);
});

test('没有增星日界时四个板块仍保留各自的工程列表，未命中板块为空', () => {
  const seller = shop('retail', { activityWindowEnd: null });
  const outside = repo('other', { activityWindowEnd: null, stars: 99999 });
  const targets = summaryTargets({ projects: [seller, outside] }, Date.parse(windowEnd));
  assert.deepEqual(targets, {
    projects: [seller], groups: { surge: [], newGrowth: [], ecommerce: [seller], livecommerce: [] },
  });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { assembleSnapshot } from '../src/data/github-data.js';
import {
  businessMaintenanceLabel, businessWindowLabel, businessWindowStart, classifyBusinessVerticals,
  selectBusinessProjects, withinBusinessWindow, withinMaintenanceWindow,
} from '../src/data/business-verticals.js';

const NOW = '2026-12-08T00:00:00.000Z';
const project = (overrides = {}) => ({
  fullName: 'owner/shop', name: 'shop', description: '', topics: [], availability: 'available',
  createdAt: '2025-06-01T00:00:00.000Z', pushedAt: '2026-11-01T00:00:00.000Z', fetchedAt: '2026-12-07T12:00:00.000Z',
  stars: 100, forks: 20, ...overrides,
});

test('电商业务识别只对明确业务信号命中', () => {
  assert.deepEqual(classifyBusinessVerticals({ name: 'mall', description: 'A multi-vendor e-commerce platform with checkout and order management.' }), ['ecommerce']);
  assert.deepEqual(classifyBusinessVerticals({ name: 'ShopifyAutoAuth', description: 'Shopify Admin API authentication adapter.', topics: ['shopify-app'] }), ['ecommerce']);
  assert.deepEqual(classifyBusinessVerticals({ name: 'goshop', description: '一个 B2C 电商平台，包含商品、订单和库存管理。' }), ['ecommerce']);
  assert.deepEqual(classifyBusinessVerticals({ name: 'ai-goofish-monitor', descriptionZh: '基于 Playwright 和 AI 实现的闲鱼多任务实时监控系统。' }), ['ecommerce']);
  assert.deepEqual(classifyBusinessVerticals({ name: 'gptibo', description: 'Self-hosted storefront, admin and Go backend.' }), ['ecommerce']);

  // 单次笼统提及、插件市场、应用商店、推荐系统里的 ecom 片段都不能误判。
  assert.deepEqual(classifyBusinessVerticals({ name: 'agents', description: 'A curated collection of AI agent use cases, including e-commerce.' }), []);
  assert.deepEqual(classifyBusinessVerticals({ name: 'plugin-marketplace', description: 'A plugin marketplace for AI coding agents.', topics: ['marketplace'] }), []);
  assert.deepEqual(classifyBusinessVerticals({ name: 'flicky', description: 'Yet Another FDroid Client', topics: ['storefront'] }), []);
  assert.deepEqual(classifyBusinessVerticals({ name: 'real-time-recommendation-analytics', description: 'End-to-end retail analytics and recommendation platform.' }), []);
  assert.deepEqual(classifyBusinessVerticals({ name: 'opc-methodology', description: '一人企业方法论，适合自媒体、电商、数字商品。' }), []);
  assert.deepEqual(classifyBusinessVerticals({ name: 'fideo-live-record', description: '直播录制软件，支持淘宝、京东直播。' }), []);
});

test('业务栏窗口为近三年创建、近两年维护，排除未知时间', () => {
  assert.equal(new Date(businessWindowStart(Date.parse(NOW))).toISOString().slice(0, 10), '2023-12-08');
  assert.equal(businessWindowLabel(Date.parse(NOW)), '2023-12-08');
  assert.equal(businessMaintenanceLabel(Date.parse(NOW)), '2024-12-08');
  assert.equal(withinBusinessWindow('2023-12-20T00:00:00.000Z', Date.parse(NOW)), true);
  assert.equal(withinBusinessWindow('2023-11-01T00:00:00.000Z', Date.parse(NOW)), false);
  assert.equal(withinBusinessWindow(null, Date.parse(NOW)), false);
  assert.equal(withinMaintenanceWindow('2024-12-20T00:00:00.000Z', Date.parse(NOW)), true);
  assert.equal(withinMaintenanceWindow('2024-11-01T00:00:00.000Z', Date.parse(NOW)), false);
  assert.equal(withinMaintenanceWindow(null, Date.parse(NOW)), false);
});

test('业务栏仅选择可用、近三年创建、近两年有维护、命中业务且匹配搜索的工程', () => {
  const rows = [
    project({ businessTags: ['ecommerce'], businessLabels: ['电商'] }),
    project({ fullName: 'old/shop', name: 'shop', createdAt: '2023-01-01T00:00:00.000Z', businessTags: ['ecommerce'] }),
    project({ fullName: 'stale/shop', name: 'shop', pushedAt: '2023-06-01T00:00:00.000Z', businessTags: ['ecommerce'] }),
    project({ fullName: 'offline/shop', name: 'shop', availability: 'unavailable', businessTags: ['ecommerce'] }),
    project({ fullName: 'other/tool', name: 'tool', businessTags: [] }),
    project({ fullName: 'fashion/store', name: 'store', description: 'Fashion storefront', businessTags: ['ecommerce'], businessLabels: ['电商'] }),
  ];
  assert.deepEqual(selectBusinessProjects(rows, { now: Date.parse(NOW) }).map(row => row.fullName),
    ['owner/shop', 'fashion/store']);
  assert.deepEqual(selectBusinessProjects(rows, { now: Date.parse(NOW), query: 'fashion' }).map(row => row.fullName), ['fashion/store']);
});

test('看板装配为近三年电商工程补上业务标签', () => {
  const snapshot = assembleSnapshot([
    project({ description: 'Open-source multi-vendor e-commerce template with checkout.' }),
    project({ fullName: 'agents/collection', name: 'collection', description: 'AI agent examples including e-commerce.' }),
  ], { now: Date.parse(NOW) });
  assert.deepEqual(snapshot.projects.find(row => row.fullName === 'owner/shop').businessTags, ['ecommerce']);
  assert.deepEqual(snapshot.projects.find(row => row.fullName === 'agents/collection').businessTags, []);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createDashboardQuota } from '../scripts/dashboard-quota.mjs';

const start = Date.parse('2026-12-28T00:00:00Z');
const iso = offset => new Date(start + offset).toISOString();
const quota = { remaining: 3200, limit: 5000, resetAt: iso(3600_000) };

test('按需查询，多个标签共享正在进行的请求和一分钟缓存', async () => {
  let time = start, calls = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const get = createDashboardQuota({ now: () => time, env: {}, readQuota: async () => {
    calls++;
    await gate;
    return { ...quota, privateField: 'omit' };
  } });
  assert.equal(calls, 0);
  const tabs = Array.from({ length: 12 }, () => get());
  assert.equal(calls, 1);
  release();
  const results = await Promise.all(tabs);
  for (const item of results) assert.deepEqual(item, { ...quota, observedAt: iso(0), source: 'live' });
  results[0].remaining = 0;
  time += 59_999;
  assert.deepEqual(await get(), { ...quota, observedAt: iso(0), source: 'cached' });
  assert.equal(calls, 1);
  time++;
  assert.deepEqual(await get(), { ...quota, observedAt: iso(60_000), source: 'live' });
  assert.equal(calls, 2);
});

test('只用服务进程的认证环境，读取 core 字段，缺少凭据时不发送匿名请求', async () => {
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url, options });
    return Response.json({ resources: { core: { remaining: 3200, limit: 5000, reset: start / 1000 + 3600 },
      search: { remaining: 15 } } });
  };
  const get = createDashboardQuota({ now: () => start, env: { GITHUB_TOKEN: '  fixture  ' }, fetchImpl });
  assert.deepEqual(await get(), { ...quota, observedAt: iso(0), source: 'live' });
  const [{ url, options }] = requests;
  assert.equal(url, 'https://api.github.com/rate_limit');
  assert.equal(options.method || 'GET', 'GET');
  assert.equal(options.headers.Authorization, 'Bearer fixture');
  assert.equal(options.redirect, 'error');
  const noCredentials = createDashboardQuota({ now: () => start, env: {}, fetchImpl });
  assert.equal(await noCredentials(), null);
  assert.equal(requests.length, 1);
});

test('禁用探测时允许旧缓存缺少上限与观测时间，绝不延长过期数据', async () => {
  let time = start, calls = 0;
  const get = createDashboardQuota({ now: () => time, env: { GITHUB_PULSE_DASHBOARD_QUOTA: '0' },
    readQuota: async () => { calls++; return quota; } });
  const cached = { remaining: 43, resetAt: iso(5000), resource: 'core', unrelated: true };
  assert.deepEqual(await get({ cached }), { remaining: 43, limit: null, resetAt: iso(5000), observedAt: null, source: 'cached' });
  time += 5000;
  assert.equal(await get({ cached }), null);
  assert.equal(await get({ cached: { ...quota, resource: 'search' } }), null);
  assert.equal(await get({ cached: { ...quota, remaining: -1 } }), null);
  assert.equal(await get({ cached: { ...quota, remaining: 5001 } }), null);
  assert.equal(await get({ cached: { ...quota, resetAt: 'invalid' } }), null);
  assert.equal(calls, 0);
});

test('查询失败或返回失效记录只回退到有效缓存，失败也触发一分钟间隔', async () => {
  let time = start, calls = 0;
  const get = createDashboardQuota({ now: () => time, env: {}, readQuota: async () => {
    calls++;
    if (calls === 1) return quota;
    if (calls === 2) throw new Error('private upstream error');
    return { ...quota, resetAt: iso(0) };
  } });
  await get();
  time += 60_000;
  const newer = { ...quota, remaining: 2500, observedAt: iso(55_000) };
  assert.deepEqual(await get({ cached: newer }), { ...newer, source: 'cached' });
  assert.equal((await get()).remaining, 2500);
  assert.equal(calls, 2);
  time += 60_000;
  assert.deepEqual(await get(), { ...newer, source: 'cached' });
  time = Date.parse(quota.resetAt);
  assert.equal(await get(), null);
});

test('所有标签遵守采集退避、接口 Retry-After 和耗尽后的重置时间', async () => {
  let time = start, calls = 0;
  const get = createDashboardQuota({ now: () => time, env: { GITHUB_TOKEN: 'fixture' }, fetchImpl: async () => {
    calls++;
    if (calls === 1) return new Response(null, { status: 429, headers: { 'Retry-After': '120' } });
    return Response.json({ resources: { core: { remaining: 0, limit: 5000, reset: start / 1000 + 3600 } } });
  } });
  assert.equal(await get({ retryAfter: iso(90_000) }), null);
  time += 60_000;
  assert.equal(await get(), null);
  assert.equal(calls, 0);
  time += 30_000;
  assert.equal(await get(), null);
  time += 119_999;
  assert.equal(await get(), null);
  assert.equal(calls, 1);
  time++;
  assert.equal((await get()).remaining, 0);
  time += 60_000;
  assert.deepEqual(await get(), { ...quota, remaining: 0, observedAt: iso(210_000), source: 'cached' });
  assert.equal(calls, 2);
});

test('四秒超时取消请求，等待期间已过期的缓存不再显示', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let time = start, signal;
  const get = createDashboardQuota({ now: () => time, env: { GITHUB_TOKEN: 'fixture' }, fetchImpl: async (url, options) => {
    signal = options.signal;
    return new Promise(() => {});
  } });
  const result = get({ cached: { ...quota, resetAt: iso(3000) } });
  t.mock.timers.tick(3999);
  assert.equal(signal.aborted, false);
  time += 4000;
  t.mock.timers.tick(1);
  assert.equal(signal.aborted, true);
  assert.equal(await result, null);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { nextCollection } from '../scripts/next-collection.mjs';

const at = (clock, date = '2026-12-31') => Date.parse(date + 'T' + clock + '+08:00');
const iso = (clock, date) => new Date(at(clock, date)).toISOString();
const next = (clock, options = {}) => nextCollection({ now: at(clock), ...options });
const regular = (clock, date) => ({ at: iso(clock, date), kind: 'regular' });
const recovery = (clock, date) => ({ at: iso(clock, date), kind: 'recovery' });

test('按北京时间找下一轮，跳过已过的时刻并跨年', () => {
  assert.deepEqual(next('08:04:59'), regular('08:05'));
  assert.deepEqual(next('08:05:01'), regular('09:10'));
  assert.deepEqual(next('23:59:59'), regular('00:05', '2027-01-01'));
  assert.deepEqual(next('09:01', { times: ['11:30', '09:30'] }), regular('09:30'));
  assert.equal(next('09:01', { times: [] }), null);
});

test('固定轮次保护期从实际启动算满 60 分钟，未满则跳过', () => {
  assert.deepEqual(next('15:20', { lastStartedAt: iso('14:40') }), regular('15:40'));
  assert.deepEqual(next('15:20', { lastStartedAt: iso('14:40:01') }), regular('00:05', '2027-01-01'));
});

test('15:00:19 才启动时跳过 15:40，仍有缺口则在末轮后 65 分钟补偿', () => {
  const options = { lastStartedAt: iso('15:00:19'), pending: 7 };
  assert.deepEqual(next('15:29', options), recovery('16:45'));
  assert.deepEqual(next('15:29', { ...options, recoveryAt: iso('15:10') }), recovery('16:45'));
  assert.deepEqual(next('15:29', { ...options, pending: 0 }), regular('00:05', '2027-01-01'));
  assert.deepEqual(next('15:29', { ...options, recoveryEnabled: false }), regular('00:05', '2027-01-01'));
});

test('守护考虑实际启动、已登记的重试时间和上游退避，向上对齐守护周期', () => {
  const options = { pending: 4, lastStartedAt: iso('15:40:01') };
  assert.deepEqual(next('16:40', options), recovery('17:00'));
  assert.deepEqual(next('16:40', { ...options, recoveryAt: iso('17:00:01') }), recovery('17:15'));
  assert.deepEqual(next('16:40', { ...options, retryAfter: iso('17:13'), intervalMinutes: 10 }), recovery('17:20'));
  assert.deepEqual(next('17:00:01', { pending: 1, recoveryAt: iso('16:45') }), recovery('17:15'));
  assert.deepEqual(next('08:02', { retryAfter: iso('09:10:01') }), regular('10:15'));
});

test('守护取整后也须为下一固定轮预留 65 分钟，不挤占跨日轮次', () => {
  assert.deepEqual(next('22:59', { pending: 1 }), recovery('23:00'));
  assert.deepEqual(next('23:00:01', { pending: 1 }), regular('00:05', '2027-01-01'));
  assert.deepEqual(next('23:45', { pending: 1, retryAfter: iso('00:06', '2027-01-01') }), regular('01:10', '2027-01-01'));
  assert.deepEqual(next('23:45', { pending: 1, recoveryAt: iso('18:10', '2027-01-01') }), regular('00:05', '2027-01-01'));
});

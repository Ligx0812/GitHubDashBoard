import { createSummaryHistory } from './summary-history.js';
import { createCategoryHistory, renderClassification } from './category-history.js';

const DAY = 86400000;
const BEIJING = 8 * 3600000;
const POLL_MS = 30_000;
const number = value => value.toLocaleString('zh-CN');
const count = value => Number.isSafeInteger(value) && value >= 0;
const validCounts = group => group && [group.total, group.covered, group.missing].every(count)
  && group.covered + group.missing === group.total;
const groupIds = { surge: 'Surge', newGrowth: 'NewGrowth', ecommerce: 'Ecommerce', livecommerce: 'Livecommerce' };
const runLabels = { complete: '', 'quota-used': '额度用完', paused: '已暂停', 'day-ended': '已跨日', superseded: '已换榜' };
const labels = { running: '采集中', paused: '等待额度', complete: '已完成', waiting: '待采集',
  unconfigured: '未配置', offline: '上次记录', unavailable: '暂无记录' };
const local = ms => new Date(ms + BEIJING).toISOString();
const clock = ms => local(ms).slice(11, 16);
const dayLabel = (at, now) => local(at).slice(0, 10) === local(now).slice(0, 10) ? '今天'
  : local(at).slice(0, 10) === local(now + DAY).slice(0, 10) ? '明天' : local(at).slice(5, 10);

// 静态部署可读取最近一次任务记录，过期记录不当作今天的进度。
function savedStatus(data, now) {
  const day = data?.scheduler?.dailyState;
  const m = day?.metadata;
  const metadata = m && { available: m.total, completed: m.total - m.totalPending, pending: m.totalPending,
    priorityRequired: m.available, priorityPending: m.pending, cutoff: m.cutoff };
  if (Date.parse(day?.target) !== Math.floor(now / DAY) * DAY || day.required !== day.available) return { metadata };
  const pending = now - Date.parse(day.windowEnd) < DAY ? day.pending : day.available;
  return { state: 'offline', target: day.target, available: day.available, pending, completed: day.available - pending,
    checkedAt: day.checkedAt, cooldown: day.cooldownPending, quota: day.quota, metadata };
}

function renderSummaryDetails(item, text, groups, run, now) {
  if (!item('Breakdown')) return;
  for (const [key, id] of Object.entries(groupIds)) {
    const group = groups?.[key];
    const known = validCounts(group);
    const hasRows = known && group.total > 0;
    const rate = !hasRows ? '—' : !group.missing ? '100%'
      : number(Math.min(99.9, Math.round(group.covered * 1000 / group.total) / 10)) + '%';
    text(id + 'Rate', rate);
    text(id + 'Count', !known ? '暂无数据' : !hasRows ? '暂无工程' : '已有 ' + number(group.covered) + ' / ' + number(group.total));
    text(id + 'Missing', hasRows ? '待补 ' + number(group.missing) : '');
    item(id).setAttribute('data-coverage', !hasRows ? 'unknown' : group.missing ? 'partial' : 'complete');
    const bar = item(id + 'Bar');
    bar.max = hasRows ? group.total : 1;
    bar.value = hasRows ? group.covered : 0;
    bar.setAttribute('aria-valuetext', hasRows ? `已覆盖 ${group.covered} 个，共 ${group.total} 个，覆盖率 ${rate}`
      : known ? '暂无工程' : '暂无数据');
  }
  const at = Date.parse(run?.at);
  const recorded = Number.isFinite(at) && Object.hasOwn(runLabels, run?.status);
  const stamp = recorded ? local(at) : '';
  const date = stamp.slice(0, 10) === local(now).slice(0, 10) ? '今天' : stamp.slice(0, 10);
  text('RunTime', recorded ? date + ' ' + stamp.slice(11, 19) : '暂无记录');
  item('RunTime').title = recorded ? '北京时间 ' + stamp.slice(0, 19).replace('T', ' ') : '';
  text('RunState', recorded ? runLabels[run.status] : '');
  for (const [id, key] of [['Added', 'added'], ['Generated', 'generated'], ['Failed', 'failed']]) {
    const value = recorded && count(run[key]) ? run[key] : null;
    text(id, value == null ? '—' : number(value));
    item(id).setAttribute('data-active', String(value > 0));
  }
}

// 摘要与分类共享额度，按服务器本地零点重置，独立于北京时间 08:00 切换的增星统计日。
function renderSummary(root, summary, now, offline) {
  if (!root.querySelector('#summaryMonitor')) return;
  const item = id => root.querySelector('#summary' + id);
  const text = (id, value) => {
    const el = item(id);
    if (el.textContent !== value) el.textContent = value;
  };
  const { usage, coverage, focus, backfillMode, resetAt } = summary || {};
  const { classification = 0 } = usage || {};
  const valid = Date.parse(resetAt) > now && usage && usage.limit > 0
    && [usage.limit, usage.remaining, usage.used, usage.onDemand, usage.backfill, classification, usage.unknown].every(count)
    && usage.remaining + usage.used === usage.limit
    && usage.onDemand + usage.backfill + classification + usage.unknown === usage.used;
  const scoped = summary && Object.hasOwn(summary, 'focus');
  const group = scoped ? focus : coverage;
  const known = validCounts(group);
  root.dataset.summary = !valid ? 'unavailable' : offline ? 'offline' : usage.remaining ? 'ready' : 'empty';
  text('Reset', !valid ? '' : offline ? '上次记录' : clock(Date.parse(resetAt)) + ' 重置');
  text('Remaining', valid ? number(usage.remaining) : '—');
  text('Limit', valid ? '/ ' + number(usage.limit) : '');
  const bar = item('Bar');
  bar.max = valid ? usage.limit : 100;
  bar.value = valid ? usage.remaining : 0;
  bar.title = valid ? `今日共享额度 ${usage.limit} 次，已用 ${usage.used} 次，剩余 ${usage.remaining} 次，中文摘要优先` : '暂无额度记录';
  bar.setAttribute('aria-valuetext', bar.title);
  text('OnDemand', valid ? number(usage.onDemand) : '—');
  text('Backfill', valid ? number(usage.backfill) : '—');
  text('Classification', valid ? number(classification) : '—');
  text('Detail', !valid ? '暂无当日用量' : usage.unknown ? `另有 ${usage.unknown} 个来源未记录`
    : offline ? '上次记录' : scoped && validCounts(coverage) ? `全目录缺 ${number(coverage.missing)} 个` : '缓存命中不占额度');
  text('Schedule', !summary ? '暂无补齐计划' : backfillMode !== 'on-publication' ? '未启用自动补齐'
    : valid && !usage.remaining ? '今日额度已用完' : '榜单更新后补齐');
  text('Scope', scoped || !summary ? '重点板块待补摘要' : '缺少中文摘要');
  text('Missing', known ? number(group.missing) : '—');
  text('Coverage', known ? `已有 ${number(group.covered)} / ${number(group.total)}` : '暂无覆盖数据');
  item('Coverage').title = scoped ? '全榜单和业务观察所有分页，按仓库去重' : '按当前目录统计，包含已校对和从 README 提取的中文摘要';
  renderSummaryDetails(item, text, summary?.groups, summary?.lastBackfill, now);
}

function validProgress(data) {
  return data && [data.available, data.completed, data.pending].every(count)
    && data.completed + data.pending === data.available;
}

function renderProgress(root, prefix, data) {
  const item = id => root.querySelector('#' + prefix + id);
  const percent = data?.available ? data.completed / data.available * 100 : null;
  // 仅剩少量工程时，不能把未完成的进度四舍五入成 100%。
  item('Percent').textContent = percent == null ? '—' : (data.pending ? Math.min(percent, 99.9) : 100).toFixed(1) + '%';
  item('Count').textContent = data ? number(data.completed) + ' / ' + number(data.available) : '';
  item('Pending').textContent = data ? number(data.pending) : '—';
  const bar = item('Bar');
  bar.value = percent ?? 0;
  bar.setAttribute('aria-valuetext', data ? `已更新 ${data.completed} 个，共 ${data.available} 个，待更新 ${data.pending} 个` : '暂无采集进度');
}

function renderMetadata(root, data, now, offline) {
  if (!root.querySelector('#metadataMonitor')) return;
  // 基础信息按北京时间零点换日，增星统计日则从北京时间 08:00 开始。
  const midnight = Math.floor((now + BEIJING) / DAY) * DAY - BEIJING;
  const valid = Date.parse(data?.cutoff) === midnight && validProgress(data);
  renderProgress(root, 'metadata', valid ? data : null);
  const detail = root.querySelector('#metadataDetail');
  const priority = valid && count(data.priorityRequired) && count(data.priorityPending) && data.priorityRequired > 0
    && data.priorityPending <= Math.min(data.pending, data.priorityRequired)
    && data.priorityRequired - data.priorityPending <= data.completed;
  detail.textContent = !valid ? '暂无当日记录' : offline ? '上次记录' : !data.available ? '暂无可用工程'
    : !data.pending ? '全部已更新' : priority ? '其中重点 ' + number(data.priorityPending) + ' 个' : '北京时间零点起';
  detail.title = priority ? `重点工程共 ${number(data.priorityRequired)} 个，待更新 ${number(data.priorityPending)} 个` : '';
}

export function renderCollection(root, data, now) {
  const item = id => root.querySelector('#collection' + id);
  const text = (id, value) => {
    const el = item(id);
    if (el.textContent !== value) el.textContent = value;
  };
  const current = Date.parse(data?.target) === Math.floor(now / DAY) * DAY;
  const valid = current && validProgress(data);
  const state = Object.hasOwn(labels, data?.state) && current ? data.state : 'unavailable';
  root.dataset.state = state;
  text('State', labels[state]);
  text('Refresh', state === 'offline' || state === 'unavailable' ? '' : local(now).slice(11, 19) + ' 刷新');
  renderProgress(root, 'collection', valid ? data : null);
  renderMetadata(root, data?.metadata, now, data?.state === 'offline');
  const checked = Date.parse(data?.checkedAt);
  const updated = Number.isFinite(checked) ? clock(checked) + ' 更新' : '按已入库数据统计';
  text('Detail', !valid ? '暂无当日记录' : state === 'offline' ? updated
    : data.cooldown > 0 ? `含 ${number(data.cooldown)} 个冷却中`
      : data.available && data.pending === 0 ? '全部已更新' : updated);
  item('Pending').title = valid ? updated : '';
  item('State').title = '每 30 秒检查一次，增星进度按已保存批次更新，每天北京时间 08:00 切换统计日';

  const quota = data?.quota;
  const reset = Date.parse(quota?.resetAt);
  const usable = reset > now && count(quota.remaining);
  root.dataset.low = String(usable && quota.remaining <= 100);
  text('Remaining', usable ? number(quota.remaining) : '—');
  text('Limit', usable && count(quota.limit) ? '/ ' + number(quota.limit) : usable ? '次' : '');
  const observed = Date.parse(quota?.observedAt);
  const cached = quota?.source === 'cached' && (!Number.isFinite(observed) || now - observed >= 60_000);
  const source = cached || state === 'offline' ? (Number.isFinite(observed) ? clock(observed) + ' ' : '') + '缓存 · ' : '';
  text('Reset', usable ? source + clock(reset) + ' 重置' : '暂无有效额度数据');
  item('Remaining').title = usable && Number.isFinite(observed) ? `GitHub REST API · core · ${clock(observed)} 查询` : 'GitHub REST API · core';
  const next = Date.parse(data?.next?.at);
  const scheduled = next > now && state !== 'offline';
  text('Next', scheduled ? clock(next) : '—');
  text('Kind', scheduled ? (data.next.kind === 'discovery' ? '发现新工程' : data.next.kind === 'recovery' ? '补采' : '定时') : '');
  text('When', scheduled ? dayLabel(next, now) + ' · 北京时间' : '暂无可用计划');
  renderSummary(root, data?.summary, now, state === 'offline');
  renderClassification(root, data?.classification, now, state === 'offline');
}

export function startCollectionMonitor(root, { page = document, fetchImpl = fetch, now = Date.now,
  onPublication = () => {}, interval = setInterval } = {}) {
  let busy = false, last = null;
  const request = async path => {
    try {
      const response = await fetchImpl(path, { cache: 'no-store', signal: AbortSignal.timeout(8000) });
      if (response.ok) return await response.json();
    } catch { /* 页面可保留本统计日最后一次成功观测。 */ }
    return null;
  };
  const refreshHistory = createSummaryHistory(root, page, request);
  const refreshCategories = createCategoryHistory(root, page, request);
  const overview = root.closest?.('#overview');
  const refreshButton = overview?.querySelector('#overviewRefresh');
  async function poll() {
    if (page.hidden || busy) return;
    busy = true;
    if (refreshButton) refreshButton.disabled = true;
    try {
      void refreshHistory?.();
      const data = await request('./api/collection-status');
      if (data?.schemaVersion === 1 && Number.isFinite(Date.parse(data.asOf)) && data.target) {
        last = data;
        renderCollection(root, data, Date.parse(data.asOf));
        void refreshCategories?.(data.classification?.lastBackfill?.at);
        if (data.publishedAt) onPublication(data.publishedAt);
      } else {
        const saved = last && Date.parse(last.target) === Math.floor(now() / DAY) * DAY ? last
          : savedStatus(await request('./src/data/status.json'), now());
        // 北京时间 08:00 后昨日增星进度失效，今天零点后的基础信息仍可显示为上次记录。
        renderCollection(root, { ...saved, state: 'offline', metadata: saved?.metadata ?? last?.metadata }, now());
      }
    } finally {
      busy = false;
      if (refreshButton) refreshButton.disabled = false;
    }
  }
  refreshButton?.addEventListener('click', poll);
  if (overview) page.defaultView?.addEventListener('hashchange', () => {
    if (!overview.hidden) void poll();
  });
  page.addEventListener('visibilitychange', poll);
  interval(poll, POLL_MS);
  return poll();
}

if (typeof document !== 'undefined') {
  const root = document.getElementById('collectionMonitor');
  if (root) startCollectionMonitor(root, { onPublication: date => {
    window.dispatchEvent(new CustomEvent('pulse:published', { detail: date }));
  } });
}

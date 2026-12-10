import { CATEGORY_META, NEW_GROWTH_BOARDS, SURGE_BOARDS, growthWindowEnd, selectNewProjectGrowth, selectSurgeProjects, selectYearlyTop30, discoverySearchPlan, assembleSnapshot, fetchGitHubProjects, loadDashboardData, translateProjects, refreshStarActivity, mergeStarActivity, mergeRepositoryStates, emptyStarActivity } from './src/data/github-data.js';
import { BUSINESS_VERTICALS, BUSINESS_VERTICAL_BY_ID, businessMaintenanceLabel, businessWindowLabel, selectBusinessProjects } from './src/data/business-verticals.js';

/* ============================================================
 * 常量
 * ============================================================ */
const DAY = 86400000;
const PAGE_SIZE = 15;
const BOARD_PREVIEW = 5;
const BUSINESS_PANELS = Object.freeze({
  ecommerce: { prefix: 'business', section: 'business', emptyLabel: '电商工程' },
  livecommerce: { prefix: 'live', section: 'livecommerce', emptyLabel: '直播电商工程' },
});

/* ============================================================
 * 单一状态对象：所有可变状态集中在这里，避免顶层散落 let
 * ============================================================ */
const S = {
  snapshot: null,
  category: 'all',
  browsePage: 1,
  businessPages: { ecommerce: 1, livecommerce: 1 },
  activityLimit: 5,
  expandedBoards: { surge: false, new: false },
  openRowDetails: new Set(),
  surgeDays: 7,
  newDays: 7,
  busy: false,
  warning: '',
  toastTimer: undefined,
  liveCount: 0,
  token: '',
  retryHistoryWithNewToken: false,
  activityLoading: false,
  activityCache: emptyStarActivity(),
  hasRendered: false,
  discoveryYearCursor: 0,
  searchTimer: undefined,
  liteMode: false,
  serverLite: false,
  serverBoards: null,
  serverDirectory: null,
  serverSeq: 0,
  // 静态分块精简模式：只加载目录索引 + 当前页所需块，其余按需/后台加载。
  staticLite: false,
  staticLiteIndex: null,
  staticLiteChunks: new Map(),
  staticLiteInflight: new Map(),
  staticLitePrefetch: null,
  staticLiteAll: false,
};
try {
  const cached = JSON.parse(localStorage.getItem('githubPulse.starActivity.v1') || 'null');
  if (cached?.schemaVersion === 1 && cached.repositories && !Array.isArray(cached.repositories)) S.activityCache = cached;
} catch { /* Ignore broken or unavailable optional cache. */ }
try {
  // Migrate the old persistent token into this tab's session; never render its value.
  S.token = sessionStorage.getItem('githubPulse.token') || localStorage.getItem('githubPulse.token') || '';
  if (S.token) sessionStorage.setItem('githubPulse.token', S.token);
  localStorage.removeItem('githubPulse.token');
  if (localStorage.getItem('githubPulse.theme') === 'light') document.body.classList.add('light');
} catch { /* Browser storage can be disabled. */ }

/* ============================================================
 * DOM 与格式化工具（纯函数，不读 S）
 * ============================================================ */
const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const known = (value) => typeof value === 'number' && Number.isFinite(value);
const validDate = (value) => value && Number.isFinite(Date.parse(value));
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const number = (value) => known(value) ? new Intl.NumberFormat('zh-CN').format(value) : '—';
const delta = (value) => known(value) ? `${value > 0 ? '+' : ''}${number(value)}` : '暂无基线';
const compact = (value) => known(value) ? new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 1 }).format(value) : '—';
const cutoffLabel = (value) => validDate(value) ? new Date(value).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) : '待获取';
const icon = (name) => `<svg aria-hidden="true"><use href="#icon-${name}"/></svg>`;
const timeAgo = (value) => {
  if (!validDate(value)) return '采样时间未知';
  const elapsed = Math.max(0, Date.now() - Date.parse(value));
  return elapsed < 60000 ? '刚刚' : elapsed < 3600000 ? `${Math.floor(elapsed / 60000)} 分钟前` : elapsed < DAY ? `${Math.floor(elapsed / 3600000)} 小时前` : `${Math.floor(elapsed / DAY)} 天前`;
};
const safeUrl = (project) => /^[-\w.]+\/[-\w.]+$/.test(project.fullName || '') ? `https://github.com/${project.fullName}` : 'https://github.com/';
const empty = (message, title = '暂无匹配工程') => `<div class="empty-state"><strong class="empty-title">${esc(title)}</strong><span class="empty-copy">${esc(message)}</span></div>`;
const renderedMarkup = new WeakMap();
const markup = (selector, html) => { const element = $(selector); if (renderedMarkup.get(element) !== html) { element.innerHTML = html; renderedMarkup.set(element, html); } };
function toast(message) { clearTimeout(S.toastTimer); $('#toastMessage').textContent = message; $('#toast').classList.add('show'); S.toastTimer = setTimeout(() => $('#toast').classList.remove('show'), 4000); }

/* ============================================================
 * 候选查询与列表过滤
 * ============================================================ */
const liveQueries = () => {
  const plan = discoverySearchPlan();
  const years = plan.filter(item => item.kind === 'year');
  return [...plan.slice(0, 3), years[S.discoveryYearCursor % years.length]].map(item => item.query);
};
function projects() {
  const query = $('#searchInput').value.trim().toLowerCase();
  return (S.snapshot?.projects || []).filter((project) => project.availability === 'available' && matchesDirectoryFilters(project, query));
}
// 目录筛选条件只依赖当前领域与搜索词；静态分块模式复用同一判据，保证与全量/精简模式一致。
function matchesDirectoryFilters(project, query) {
  if (S.category !== 'all' && project.category !== S.category) return false;
  if (!query) return true;
  return [project.fullName, project.name, project.description, project.descriptionZh, project.originalDescription, project.language, project.categoryLabel, ...(project.categoryTagLabels || []), ...(project.businessLabels || []), ...(project.topics || [])].join(' ').toLowerCase().includes(query);
}
const directoryFilterActive = () => S.category !== 'all' || Boolean($('#searchInput').value.trim());
function businessProjects(verticalId = 'ecommerce') {
  const projects = S.snapshot?.projects || [];
  return selectBusinessProjects(projects, { business: verticalId, query: $('#searchInput').value, now: Date.now() });
}
function allBusinessProjects(verticalId = 'ecommerce') {
  return selectBusinessProjects(S.snapshot?.projects || [], { business: verticalId, now: Date.now() });
}
const sorted = (list, field, limit) => list.filter((project) => known(project[field])).slice().sort((a, b) => b[field] - a[field] || (b.stars || 0) - (a.stars || 0) || a.fullName.localeCompare(b.fullName)).slice(0, limit);
function directoryProjects(list) {
  const end = S.precomputedWindowEnd || (S.snapshot ? growthWindowEnd(S.snapshot) : null);
  const comparableGrowth = project => end && project.activityWindowEnd === end && known(project.weekAdded) ? project.weekAdded : -1;
  return list.slice().sort((a, b) => comparableGrowth(b) - comparableGrowth(a) || (known(b.stars) ? b.stars : -1) - (known(a.stars) ? a.stars : -1) || a.fullName.localeCompare(b.fullName));
}

/* ============================================================
 * 单行仓库渲染
 * ============================================================ */
function row(project, index, field = 'stars', scope = 'directory') {
  const detailKey = `${scope}:${project.fullName}`;
  const growth = ['weekStars', 'monthStars', 'threeDayAdded', 'weekAdded', 'monthAdded'].includes(field);
  const created = validDate(project.createdAt) ? project.createdAt.slice(0, 10) : '创建日期待核验';
  const sampled = field.endsWith('Added') ? `GitHub 历史 · ${timeAgo(project.activityFetchedAt)} · 统计截至 ${cutoffLabel(project.activityWindowEnd)}` : validDate(project.fetchedAt) ? timeAgo(project.fetchedAt) : project.sampleDate ? `${project.sampleDate} 快照` : '采样时间未知';
  const license = project.license && project.license !== 'NOASSERTION' ? project.license : '许可证未知';
  const risk = project.licenseRisk === 'unknown' || project.licenseRisk === 'risky';
  // Persisted Chinese description first; the original stays as a tooltip.
  const displayDescription = project.descriptionZh || project.description || '暂无描述';
  const translated = Boolean(project.descriptionZh || project.originalDescription);
  const originalTooltip = translated && project.description ? ` title="${esc(project.description)}"` : '';
  const categoryChip = project.categoryLabel
    ? `<span class="category-chip" style="--category-color:${esc(project.categoryColor)}">${esc(project.categoryLabel)}</span>` : '';
  const businessScope = scope === 'business' || scope === 'livecommerce';
  const businessId = scope === 'livecommerce' ? 'livecommerce' : 'ecommerce';
  const businessIndex = project.businessTags?.indexOf(businessId) ?? -1;
  const businessChip = businessScope && businessIndex >= 0
    ? `<span class="business-chip${scope === 'livecommerce' ? ' live-chip' : ''}">${esc(project.businessLabels?.[businessIndex] || BUSINESS_VERTICAL_BY_ID[businessId]?.shortLabel || '业务')}</span>` : '';
  const categoryTags = (project.categoryTagLabels || []).map((label) => `<span class="category-tag">${esc(label)}</span>`).join('');
  const accel = project.accelerating
    ? `<span class="accel-badge" title="本周官方新增达到上周 3 倍以上">${icon('rise')} ${project.accelerationRatio !== null ? `×${project.accelerationRatio >= 10 ? Math.round(project.accelerationRatio) : project.accelerationRatio.toFixed(1)}` : '新爆发'}</span>` : '';
  const baseGrowthLabel = { weekAdded: '7 日新增', monthAdded: '30 日新增', threeDayAdded: '3 日新增', weekStars: '7 日净增', monthStars: '30 日净增' }[field];
  const commonWindowEnd = S.precomputedWindowEnd || (S.snapshot ? growthWindowEnd(S.snapshot) : null);
  const staleGrowth = (scope === 'directory' || businessScope) && known(project[field]) && project.activityWindowEnd !== commonWindowEnd;
  const growthLabel = staleGrowth ? `缓存 ${baseGrowthLabel} · 截至 ${cutoffLabel(project.activityWindowEnd)}` : baseGrowthLabel;
  return `<article class="repo-row">
    <span class="repo-rank">${String(index + 1).padStart(2, '0')}</span>
    <div class="repo-details"><div class="repo-name"><a class="repo-link" href="${esc(safeUrl(project))}" target="_blank" rel="noopener noreferrer">${esc(project.fullName)}</a>${accel}</div><div class="repo-desc"${originalTooltip}>${esc(displayDescription)}</div><div class="repo-meta">${businessChip}${categoryChip}<span class="lang-chip">${esc(project.language || '未知语言')}</span><span class="license-chip ${risk ? 'risky' : ''}">${esc(license)}</span></div>
      <details class="repo-extra" data-project="${esc(project.fullName)}" data-key="${esc(detailKey)}"${S.openRowDetails.has(detailKey) ? ' open' : ''}><summary aria-label="${esc(project.fullName)} 的详情与原文">详情${translated ? '与原文' : ''}${icon('chevron')}</summary><div class="repo-extra-body"><p>${esc(displayDescription)}</p>${translated && project.description ? `<p>原文：${esc(project.description)}</p>` : ''}${categoryTags ? `<div class="repo-meta">${categoryTags}</div>` : ''}<p class="repo-signals">创建于 ${esc(created)} · 采样于 ${esc(sampled)}${translated ? ' · 机器翻译' : ''} · Forks ${number(project.forks)}</p></div></details>
    </div>
    <div class="repo-stats">${growth ? `<span class="delta ${project[field] < 0 ? 'negative' : ''}"><span class="delta-label">${growthLabel}</span>${known(project[field]) ? delta(project[field]) : '—'}</span>` : ''}${field === 'opportunityScore' ? `<span class="score-badge">评分 ${number(project.opportunityScore)}</span>` : ''}<span class="stars">${number(project.stars)} Stars</span><span class="forks">${number(project.forks)} Forks</span></div>
  </article>`;
}

/* ============================================================
 * 面板渲染（按从上到下的页面顺序）
 * ============================================================ */
function renderMetrics(list) {
  const end = growthWindowEnd(S.snapshot);
  const week = list.filter((p) => p.activityWindowEnd === end && known(p.weekAdded));
  const pushes = list.filter((p) => validDate(p.pushedAt));
  const recent = pushes.filter((p) => Date.now() - Date.parse(p.pushedAt) >= 0 && Date.now() - Date.parse(p.pushedAt) <= DAY);
  $('#trackedCount').textContent = number(list.length);
  $('#newToday').textContent = pushes.length ? number(recent.length) : '—';
  $('#activityCoverage').textContent = `${pushes.length}/${list.length} 个仓库有已核验的推送时间`;
  $('#weeklyStars').textContent = week.length ? delta(week.reduce((sum, p) => sum + p.weekAdded, 0)) : '待获取';
  $('#growthMetricLabel').textContent = `一周新增 Stars · 截至 ${cutoffLabel(end)}`;
  $('#growthCoverage').textContent = `${number(week.length)} / ${number(list.length)} 个工程有完整历史${list.length ? ` · 覆盖 ${(week.length / list.length * 100).toFixed(1)}%` : ''}`;
  $('#mobileMetricSummary').textContent = `${compact(list.length)} 个工程 · 历史覆盖 ${list.length ? (week.length / list.length * 100).toFixed(1) : '0'}%`;
  const last = S.snapshot.lastUpdated || S.snapshot.fetchedAt;
  $('#lastUpdated').textContent = last ? `${timeAgo(last)}采样` : '采样时间未记录';
  $('#footerUpdated').textContent = validDate(last) ? new Date(last).toLocaleString('zh-CN', { hour12: false }) : '仅有历史日期，未记录准确时间';
  $('#sidebarUpdated').textContent = last ? `最近采样 ${timeAgo(last)}` : '采样时间未记录';
  $('#sourceLabel').textContent = S.busy ? '正在获取 GitHub 数据' : S.liveCount ? 'GitHub API · 部分样本已更新' : '已保存的 GitHub 快照';
  const base = S.liveCount ? `本次成功获取 ${S.liveCount} 个仓库；其余保留已保存快照。` : '当前展示已保存快照，刷新后获取公开 API 样本。';
  const notice = S.warning || (S.snapshot.warning ? '保存的快照包含未完成的采集批次；未更新项保留原采样状态。' : '');
  const truncation = S.snapshot.coverage?.truncated ? '搜索只取各范围前 100 个结果。' : '';
  const pending = S.snapshot.coverage?.unverified || 0;
  $('#dataStatus').textContent = `${notice ? `${notice} ` : ''}${base}${truncation}${pending ? `另有 ${pending} 个旧导入候选待核验，暂不参与统计。` : ''} 飙升榜对全部已收录工程按榜单截止时刻前 7/30 个完整统计日官方新增 Stars 排名，不限创建时间；新建榜仅统计对应 3/7/30 个完整统计日内新建的工程。未结束统计日不纳入；缓存按真实完整日截止时间展示，七天以上旧历史不参与。仅收录近三年创建的工程，年度总星榜按 UTC 创建年份各取 Top30。所有榜单均为已收录样本，非 GitHub 全站排名。`;
  $('#historyStatus').textContent = S.activityLoading ? '正在获取 GitHub 官方历史，成功记录会即时展示…' : S.activityCache.status?.message || '优先使用 GitHub 历史缓存；无需从零积累 7/30 天。';
  $('#dataStatus').classList.toggle('has-warning', !!notice);
  $('#provenanceDetails').classList.toggle('has-warning', !!notice);
  $('#provenanceSummary').textContent = notice ? '更新提示 · 查看数据说明' : '数据范围与统计口径';
}
function renderActivity(list) {
  const recent = list.filter((p) => validDate(p.pushedAt) && Date.now() - Date.parse(p.pushedAt) >= 0 && Date.now() - Date.parse(p.pushedAt) <= DAY).sort((a, b) => Date.parse(b.pushedAt) - Date.parse(a.pushedAt));
  markup('#activityList', recent.slice(0, S.activityLimit).map((p, i) => `<div class="activity-item">${row(p, i, 'stars', 'activity')}<span class="activity-time">最近推送 ${esc(timeAgo(p.pushedAt))}</span></div>`).join('') || empty('当前采样中没有已核验的近 24 小时代码更新；这不代表 GitHub 上没有工程更新。'));
  $('#activityExpand').hidden = recent.length <= 5;
  $('#activityExpand').textContent = S.activityLimit >= recent.length ? '收起' : `再显示 ${Math.min(30, recent.length - S.activityLimit)} 个`;
}
function renderCategories() {
  const all = (S.snapshot?.projects || []).filter((p) => p.availability === 'available');
  const groups = CATEGORY_META.map((meta) => ({ ...meta, count: all.filter((p) => p.category === meta.id).length }));
  markup('#categoryTabs', [{ id: 'all', label: '全部', count: all.length }, ...groups].map((c) => `<button class="category-tab ${c.id === S.category ? 'active' : ''}" data-category="${esc(c.id)}" aria-pressed="${c.id === S.category}">${esc(c.label)} <span>${c.count}</span></button>`).join(''));
}
function renderBoard(selector, buttonSelector, entries, field, expanded, limit, fallback) {
  markup(selector, entries.slice(0, expanded ? limit : BOARD_PREVIEW).map((p, i) => row(p, i, field, selector.slice(1))).join('') || fallback);
  const button = $(buttonSelector);
  button.hidden = entries.length <= BOARD_PREVIEW;
  button.setAttribute('aria-expanded', String(expanded));
  button.textContent = expanded ? '收起为前 5 名' : `查看完整 Top${limit}（共 ${entries.length} 个）`;
}
function renderDirectory(list) {
  const pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
  S.browsePage = Math.min(Math.max(S.browsePage, 1), pages);
  const offset = (S.browsePage - 1) * PAGE_SIZE;
  const browse = directoryProjects(list).slice(offset, offset + PAGE_SIZE);
  markup('#repositoryTable', browse.map((p, i) => row(p, offset + i, 'weekAdded')).join('') || empty('没有符合筛选条件的已收录工程。'));
  $('#browseCount').textContent = list.length ? `${offset + 1}–${offset + browse.length} / ${number(list.length)} 个` : '0 个工程';
  $('#pageStatus').textContent = `第 ${S.browsePage} / ${pages} 页`;
  $('#previousPage').disabled = S.browsePage <= 1;
  $('#loadMore').disabled = S.browsePage >= pages;
  $('#loadMore').hidden = pages <= 1;
  $('#previousPage').hidden = pages <= 1;
}
function renderBusinessPanel(verticalId, source = null) {
  const vertical = BUSINESS_VERTICAL_BY_ID[verticalId];
  const panel = BUSINESS_PANELS[verticalId];
  if (!vertical || !panel) return;
  const { prefix, emptyLabel } = panel;
  // 服务端精简模式传入 /api/boards 的已排序业务列表；null 时仍用本地快照现算。
  const total = source ? Number(source.count) || 0 : allBusinessProjects(verticalId).length;
  const list = source ? (Array.isArray(source.projects) ? source.projects : []) : directoryProjects(businessProjects(verticalId));
  const pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
  S.businessPages[verticalId] = Math.min(Math.max(S.businessPages[verticalId] || 1, 1), pages);
  const page = S.businessPages[verticalId];
  const offset = (page - 1) * PAGE_SIZE;
  const browse = list.slice(offset, offset + PAGE_SIZE);
  markup(`#${prefix}Table`, browse.map((p, i) => row(p, offset + i, 'weekAdded', verticalId)).join('') || empty(
    $('#searchInput').value.trim() ? `当前搜索条件下没有匹配的${vertical.label}工程。` : `当前样本中还没有近三年创建、近两年有维护的${vertical.label}工程。`,
    `暂无${emptyLabel}`));
  const filtered = Boolean($('#searchInput').value.trim());
  $(`#${prefix}NavCount`).textContent = number(total);
  $(`#${prefix}Count`).textContent = filtered ? `${number(list.length)} / 全部 ${number(total)} 个` : `全部 ${number(total)} 个`;
  $(`#${prefix}Subtitle`).textContent = `近三年创建 · 近两年有维护 · 按 7 日新增排序 · 共 ${number(total)} 个`;
  const windowLabel = source?.windowLabel || businessWindowLabel(Date.now(), vertical.windowYears);
  const maintenanceLabel = source?.maintenanceLabel || businessMaintenanceLabel(Date.now(), vertical.maintenanceYears);
  $(`#${prefix}Note`).textContent = `业务识别基于仓库 topics、描述与名称中的${vertical.description}等关键词；仅展示 ${windowLabel} 之后创建、且 ${maintenanceLabel} 之后有推送维护、当前可访问的已采样工程。覆盖当前样本，不是 GitHub 全站。`;
  $(`#${prefix}PageStatus`).textContent = list.length
    ? `第 ${page} / ${pages} 页 · ${offset + 1}–${offset + browse.length} / ${number(list.length)} 个` : '0 个工程';
  $(`#${prefix}Prev`).disabled = page <= 1;
  $(`#${prefix}Next`).disabled = page >= pages;
  $(`#${prefix}Prev`).hidden = pages <= 1;
  $(`#${prefix}Next`).hidden = pages <= 1;
}
function renderBusiness() {
  for (const vertical of BUSINESS_VERTICALS) renderBusinessPanel(vertical.id);
}
function renderSurgeBoard(surge, config, fallback) {
  $('#surgeSubtitle').textContent = `${S.surgeDays} 日增星 · 截至 ${cutoffLabel(surge.windowEnd)} · ${surge.coverage.eligible}/${surge.coverage.candidates} 个可排名 · 样本榜`;
  $('#surgeNote').textContent = surge.windowEnd
    ? `统计至 ${new Date(surge.windowEnd).toLocaleString('zh-CN', { hour12: false })}（不含）。GitHub 官方历史 · 覆盖 ${surge.coverage.eligible}/${surge.coverage.candidates} 个工程，待补 ${surge.coverage.pending} 个；其中 ${surge.coverage.accelerating} 个加速上升（🚀 本周新增 ≥ 上周 3 倍）。样本排行，非全站 Top。`
    : '等待官方统计日界；历史缓存就绪后自动排名。';
  renderBoard('#surgeBoardTable', '#surgeExpand', surge.projects || [], config.field, S.expandedBoards.surge, surge.limit ?? config.limit, fallback);
}
function renderNewBoard(board, config, fallback) {
  const { field, coverage } = board;
  const window = board.windowStart ? `${new Date(board.windowStart).toLocaleString('zh-CN', { hour12: false })} 至 ${new Date(board.windowEnd).toLocaleString('zh-CN', { hour12: false })}` : '等待官方统计日界';
  $('#newSubtitle').textContent = `${S.newDays} 日内新建 · 截至 ${cutoffLabel(board.windowEnd)} · ${coverage.eligible}/${coverage.candidates} 个可排名 · 样本榜`;
  $('#newNote').textContent = `${window}（结束时刻不含）。GitHub 官方历史 · 覆盖 ${coverage.eligible}/${coverage.candidates} 个新建工程，待补 ${coverage.pending} 个${coverage.windowPending ? `；另有 ${coverage.windowPending} 个近期工程等待确定日界` : ''}；当前筛选 ${coverage.createdAtUnknown} 个创建时间未知。样本排行，非全站 Top。`;
  renderBoard('#newBoardTable', '#newExpand', board.projects || [], field, S.expandedBoards.new, config.limit, fallback);
}
function renderRankings(list) {
  const surgeConfig = SURGE_BOARDS.find((b) => b.days === S.surgeDays) || SURGE_BOARDS[0];
  const surge = selectSurgeProjects(S.snapshot, { ...surgeConfig, category: S.category, query: $('#searchInput').value });
  renderSurgeBoard(surge, surgeConfig, empty(
    S.activityLoading ? '正在获取官方历史，成功记录会即时展示。' : S.activityCache.status?.message || '已收录工程的完整官方历史待补齐；限额时可配置 Token 后重试。',
    '暂无历史完整的工程'));
  const newConfig = NEW_GROWTH_BOARDS.find((b) => b.days === S.newDays) || NEW_GROWTH_BOARDS[1];
  const board = selectNewProjectGrowth(S.snapshot, { ...newConfig, category: S.category, query: $('#searchInput').value });
  const { coverage } = board;
  renderNewBoard(board, newConfig, empty(
    S.activityLoading ? '正在获取官方历史，成功记录会即时展示。' : S.activityCache.status?.message || (coverage.candidates || coverage.windowPending ? '新建候选的完整官方历史待补齐；限额时可配置 Token 后重试。' : '当前窗口没有符合筛选条件且历史完整的新建工程。'),
    coverage.candidates || coverage.windowPending ? '新建工程历史待获取' : '暂无匹配的新建工程'));
  markup('#opportunityTable', sorted(list, 'opportunityScore', 10).map((p, i) => row(p, i, 'opportunityScore', 'opportunity')).join('') || empty('研究评分所需的增长或活跃度数据不足，暂不排名。', '等待完整研究数据'));
  renderYearly(list);
  renderDirectory(list);
}
function renderYearly(list, groups = selectYearlyTop30(S.snapshot, { category: S.category, query: $('#searchInput').value })) {
  const openYears = new Set($$('#yearlyBoard details[open]').map(element => Number(element.dataset.year)));
  const initialized = $('#yearlyBoard').dataset.initialized === 'true';
  markup('#yearlyBoard', groups.map((g, i) => `<details class="yearly-group" data-year="${g.year}" ${initialized ? openYears.has(g.year) ? 'open' : '' : i === 0 ? 'open' : ''}><summary class="yearly-group-head"><strong>${g.year} 年新建工程 <span class="top-badge">TOP 30</span></strong><span>${g.projects.length} / ${g.coverage.eligible} 个</span></summary><p class="panel-note">${i === 0 ? '本年度截至最近成功采样；' : ''}按当前累计 Stars 排序 · 当前筛选 ${g.coverage.candidates} 个该年工程 · ${g.coverage.candidates - g.coverage.eligible} 个总 Stars 待补</p>${g.projects.map((p, index) => row(p, index, 'stars', `year-${g.year}`)).join('') || empty(`${g.year} 年暂无符合筛选且创建日期与总 Stars 已核验的工程。`)}</details>`).join(''));
  $('#yearlyBoard').dataset.initialized = 'true';
}
function renderAll() {
  if (!S.snapshot) return;
  // 原生 details 的 toggle 事件可能晚于数据进度回调，直接保留当前展开状态。
  S.openRowDetails.clear();
  $$('.repo-extra[open]').forEach(details => S.openRowDetails.add(details.dataset.key));
  const focusedDetails = document.activeElement?.closest?.('.repo-extra');
  const focusedProject = focusedDetails?.dataset.project;
  const focusedRegion = focusedDetails?.closest('.ranking-table, .activity-list')?.id;
  // 数据补齐会改变上方榜单高度，保持正在阅读的区域在原位置。
  const readingAnchor = S.hasRendered && window.scrollY > 0
    ? $$('.surge-panel, #rankings, #directory, #business, #livecommerce, #morePanel').find(element => element.getBoundingClientRect().bottom > $('.topbar').getBoundingClientRect().bottom)
    : null;
  const anchorTop = readingAnchor?.getBoundingClientRect().top;
  S.activityCache = mergeStarActivity(S.activityCache, S.snapshot.starActivity);
  S.snapshot = assembleSnapshot(S.snapshot.projects, { history: S.snapshot.history, starActivity: S.activityCache, fetchedAt: S.snapshot.lastUpdated, source: S.snapshot.source, coverage: S.snapshot.coverage, warning: S.snapshot.warning });
  S.activityCache = S.snapshot.starActivity;
  const list = projects();
  renderMetrics(list); renderCategories(); renderActivity(list); renderRankings(list); renderBusiness();
  if (readingAnchor) {
    const shift = readingAnchor.getBoundingClientRect().top - anchorTop;
    if (Math.abs(shift) > 1) window.scrollBy({ top: shift, behavior: 'instant' });
  }
  if (focusedRegion && focusedProject) $$(`#${focusedRegion} .repo-extra`).find(details => details.dataset.project === focusedProject)?.querySelector('summary')?.focus({ preventScroll: true });
  S.hasRendered = true;
}

/* ============================================================
 * 数据刷新
 * ============================================================ */
async function refresh({ silent = false } = {}) {
  if (S.busy) return;
  S.liteMode = false;
  S.serverLite = false;
  S.staticLite = false;
  S.staticLiteIndex = null;
  S.staticLiteChunks = new Map();
  S.staticLiteInflight = new Map();
  S.staticLitePrefetch = null;
  S.staticLiteAll = false;
  S.serverSeq += 1;
  S.busy = true; $('#refreshButton').disabled = true; $('#refreshButton').classList.add('loading');
  const controller = new AbortController(); const timeout = setTimeout(() => controller.abort(), 35000);
  try {
    try {
      const saved = await loadDashboardData({ signal: controller.signal });
      if (!S.snapshot) S.snapshot = saved;
      else {
        const merged = mergeRepositoryStates({ ...S.snapshot, starActivity: S.activityCache }, saved);
        const fetchedAt = [S.snapshot.lastUpdated, saved.lastUpdated].filter(validDate).sort().at(-1) || null;
        S.snapshot = assembleSnapshot(merged.projects, { history: merged.history, starActivity: merged.starActivity, fetchedAt, source: S.snapshot.source, coverage: S.snapshot.coverage, warning: saved.warning });
        S.activityCache = S.snapshot.starActivity;
      }
    } catch (error) { if (!S.snapshot) S.snapshot = assembleSnapshot([], { warning: error.message }); }
    renderAll();
    const rows = await fetchGitHubProjects({ token: S.token, queries: liveQueries(), maxPages: 1, signal: controller.signal });
    S.discoveryYearCursor += 1;
    if (!rows.length) throw new Error('GitHub 未返回可用仓库');
    const merged = mergeRepositoryStates({ ...S.snapshot, starActivity: S.activityCache }, { projects: rows });
    const next = assembleSnapshot(merged.projects, { history: merged.history, starActivity: merged.starActivity, source: 'live-sample', fetchedAt: new Date().toISOString(), coverage: rows.coverage || {} });
    S.snapshot = next;
    S.activityCache = next.starActivity;
    S.liveCount = rows.length;
    S.warning = rows.coverage?.warning || '';
    renderAll();
    if (!silent) toast(`已获取 ${rows.length} 个公开仓库，历史不足的指标保持未知。`);
  } catch (error) {
    S.warning = `更新未完成：${error.name === 'AbortError' ? '请求超时' : error.message}。保留最近可用快照。`;
    if (!silent) toast(S.warning);
    if (!S.snapshot) $('#dataStatus').textContent = S.warning;
  } finally {
    clearTimeout(timeout);
    if (S.snapshot?.projects.length) {
      S.activityLoading = true; renderAll();
      try {
        S.activityCache = await refreshStarActivity(S.snapshot.projects, S.activityCache, { token: S.token, force: S.retryHistoryWithNewToken, limit: S.token ? 120 : 40, maxRuntimeMs: 45000,
          onProgress: (cache) => { S.activityCache = cache; S.snapshot.starActivity = cache; renderAll(); } });
        S.snapshot.starActivity = S.activityCache;
        try { localStorage.setItem('githubPulse.starActivity.v1', JSON.stringify(S.activityCache)); } catch { /* Storage full or disabled: keep memory cache. */ }
      } catch { S.activityCache.status = { ...S.activityCache.status, message: '官方历史暂不可用；保留最近成功缓存' }; }
      S.activityLoading = false;
      S.retryHistoryWithNewToken = false;
    }
    S.busy = false; $('#refreshButton').disabled = false; $('#refreshButton').classList.remove('loading'); renderAll();
  }
}
function setToken(value) { const next = String(value || '').trim(); if (next && next !== S.token) S.retryHistoryWithNewToken = true; S.token = next; try { if (S.token) sessionStorage.setItem('githubPulse.token', S.token); else sessionStorage.removeItem('githubPulse.token'); } catch {} }

/* ============================================================
 * 事件绑定
 * ============================================================ */
$('#refreshButton').addEventListener('click', () => {
  // The help page owns the token field now; pick up anything saved there in this tab.
  try { const stored = sessionStorage.getItem('githubPulse.token') || ''; if (stored !== S.token) setToken(stored); } catch { /* storage disabled */ }
  refresh();
});
function resetBrowsing() { S.browsePage = 1; for (const vertical of BUSINESS_VERTICALS) S.businessPages[vertical.id] = 1; S.activityLimit = 5; S.expandedBoards.surge = false; S.expandedBoards.new = false; }
$('#searchInput').addEventListener('input', () => { clearTimeout(S.searchTimer); S.searchTimer = setTimeout(() => { resetBrowsing(); refreshView({ boards: true }); }, 150); });
$('#searchInput').addEventListener('keydown', (event) => { if (event.key === 'Enter') $('#repositoryTable a')?.click(); });
function changePage(direction) {
  if (S.serverLite) return changeServerPage(direction);
  if (S.staticLite) return changeStaticPage(direction);
  S.browsePage += direction;
  renderDirectory(projects());
  $('#directory').scrollIntoView?.({ block: 'start' });
  $('#directory').focus({ preventScroll: true });
}
$('#loadMore').addEventListener('click', () => changePage(1));
$('#previousPage').addEventListener('click', () => changePage(-1));
function changeBusinessPage(verticalId, direction) {
  S.businessPages[verticalId] = (S.businessPages[verticalId] || 1) + direction;
  if (S.serverLite) {
    const panel = (S.serverBoards?.business || []).find((entry) => entry.id === verticalId);
    if (!panel) return;
    renderBusinessPanel(verticalId, panel);
  } else if (S.staticLite) {
    // 静态分块模式保留全局预计算业务面板，分页也在这份全局列表上进行。
    const panel = (S.precomputed?.business || []).find((entry) => entry.id === verticalId);
    if (!panel) return;
    renderBusinessPanel(verticalId, panel);
  } else renderBusinessPanel(verticalId);
  const section = BUSINESS_PANELS[verticalId]?.section;
  $(`#${section}`).scrollIntoView?.({ block: 'start' });
  $(`#${section}`).focus({ preventScroll: true });
}
for (const vertical of BUSINESS_VERTICALS) {
  const prefix = BUSINESS_PANELS[vertical.id]?.prefix;
  if (!prefix) continue;
  $(`#${prefix}Next`).addEventListener('click', () => changeBusinessPage(vertical.id, 1));
  $(`#${prefix}Prev`).addEventListener('click', () => changeBusinessPage(vertical.id, -1));
}
$('#activityExpand').addEventListener('click', () => {
  if (S.serverLite || S.staticLite) return; // 精简模式不包含 24 小时活动明细。
  const count = projects().filter(p => validDate(p.pushedAt) && Date.now() - Date.parse(p.pushedAt) >= 0 && Date.now() - Date.parse(p.pushedAt) <= DAY).length;
  S.activityLimit = S.activityLimit >= count ? 5 : S.activityLimit + 30;
  renderActivity(projects());
});
$('#categoryTabs').addEventListener('click', (event) => { const button = event.target.closest('[data-category]'); if (button) { S.category = button.dataset.category; resetBrowsing(); refreshView({ boards: true }).then(() => $(`#categoryTabs [data-category="${S.category}"]`)?.focus({ preventScroll: true })); } });
$('#surgeTabs').addEventListener('click', (event) => { const button = event.target.closest('[data-days]'); if (!button) return; S.surgeDays = Number(button.dataset.days); S.expandedBoards.surge = false; $$('#surgeTabs .category-tab').forEach((tab) => { const active = tab === button; tab.classList.toggle('active', active); tab.setAttribute('aria-pressed', active); }); renderView(); });
$('#newTabs').addEventListener('click', (event) => { const button = event.target.closest('[data-days]'); if (!button) return; S.newDays = Number(button.dataset.days); S.expandedBoards.new = false; $$('#newTabs .category-tab').forEach((tab) => { const active = tab === button; tab.classList.toggle('active', active); tab.setAttribute('aria-pressed', active); }); renderView(); });
for (const [key, table, trigger, heading] of [['surge', '#surgeBoardTable', '#surgeExpand', '#surging'], ['new', '#newBoardTable', '#newExpand', '#rankings']]) {
  $(trigger).addEventListener('click', () => {
    S.expandedBoards[key] = !S.expandedBoards[key];
    if (S.serverLite) renderServerRankings();
    else if (S.staticLite) renderPrecomputedBoards(S.precomputed);
    else renderRankings(projects());
    if (S.expandedBoards[key]) $(table).querySelector?.('.repo-row:nth-child(6) .repo-link')?.focus();
    else { $(heading).scrollIntoView?.({ block: 'start' }); $(heading).focus({ preventScroll: true }); }
  });
}
document.addEventListener('toggle', (event) => {
  const details = event.target;
  if (details.matches?.('.repo-extra')) {
    if (details.open) S.openRowDetails.add(details.dataset.key);
    else S.openRowDetails.delete(details.dataset.key);
  }
}, true);
$('#themeToggle').addEventListener('click', () => { const light = document.body.classList.toggle('light'); try { localStorage.setItem('githubPulse.theme', light ? 'light' : 'dark'); } catch {} });
$('#translateButton').addEventListener('click', async () => {
  if (!S.snapshot && !S.serverDirectory && !S.staticLite) return;
  const button = $('#translateButton'); button.disabled = true;
  const controller = new AbortController(); const timeout = setTimeout(() => controller.abort(), 20000);
  // 精简模式只有当前目录页：直接翻译这一页的仓库对象，避免为翻译加载整份目录。
  if (S.staticLite && directoryFilterActive() && !S.staticLiteAll) await loadAllStaticChunks();
  const pageProjects = S.serverLite
    ? (S.serverDirectory?.projects || [])
    : S.staticLite
      ? staticLitePageProjects()
      : directoryProjects(projects()).slice((S.browsePage - 1) * PAGE_SIZE, S.browsePage * PAGE_SIZE);
  try { const result = await translateProjects(pageProjects, { signal: controller.signal });
    if (S.serverLite) renderServerDirectory(); else if (S.staticLite) renderStaticLite(); else renderAll();
    const used = Object.entries(result.providers || {}).filter(([, n]) => n).map(([name]) => name === 'google' ? 'Google 翻译' : 'MyMemory');
    toast(`已翻译 ${result.translated}/${result.total} 条描述${used.length ? `（${used.join('、')}）` : ''}；未成功的保留原文。`); }
  catch { toast('翻译服务暂不可用，保留原文。'); }
  finally { clearTimeout(timeout); button.disabled = false; }
});

/* ============================================================
 * 导航（hash / 滚动 / 响应式）
 * ============================================================ */
const viewLabels = { surging: '飙升榜', rankings: '新建工程榜', directory: '工程目录', business: '电商与零售', livecommerce: '直播电商', more: '更多视角' };
function markNavigation(view) {
  $$('.nav-item[data-view]').forEach((item) => {
    const active = item.dataset.view === view;
    item.classList.toggle('active', active);
    if (active) item.setAttribute('aria-current', 'location'); else item.removeAttribute('aria-current');
  });
  $('.breadcrumb strong').textContent = viewLabels[view];
}
function syncNavigation() {
  const hash = window.location?.hash.slice(1);
  if (hash === 'trend') window.history?.replaceState(null, '', '#surging');
  const view = viewLabels[hash] ? hash : 'surging';
  if (view === 'more') $('#morePanel').open = true;
  markNavigation(view);
}
window.addEventListener?.('hashchange', syncNavigation);
syncNavigation();
function alignInitialNavigation() {
  const view = window.location?.hash.slice(1);
  if ((S.snapshot || S.serverLite || S.staticLite) && viewLabels[view]) $(`#${view}`).scrollIntoView?.({ block: 'start', behavior: 'instant' });
}
window.addEventListener?.('load', () => window.requestAnimationFrame?.(alignInitialNavigation), { once: true });
// 按实际滚动位置更新导航，不向浏览器历史追加滚动记录。
if (window.requestAnimationFrame) {
  let scrollScheduled = false;
  const updateNavigation = () => {
    scrollScheduled = false;
    const offset = $('.topbar').getBoundingClientRect().bottom + 32;
    let view = 'surging';
    for (const id of Object.keys(viewLabels)) {
      if ($(`#${id}`).getBoundingClientRect().top <= offset) view = id;
    }
    markNavigation(view);
  };
  window.addEventListener('scroll', () => {
    if (!scrollScheduled) { scrollScheduled = true; window.requestAnimationFrame(updateNavigation); }
  }, { passive: true });
}
if (window.matchMedia) {
  const mobile = window.matchMedia('(max-width: 700px)');
  const updateMetrics = () => { $('#metricsDisclosure').open = !mobile.matches; };
  updateMetrics();
  mobile.addEventListener('change', updateMetrics);
}
const isMac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || '');
if (!isMac) $('#searchKbd').textContent = 'Ctrl K';
document.addEventListener('keydown', (event) => { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); $('#searchInput').focus(); } });

/* ============================================================
 * 启动与对外 API
 * ============================================================ */
function renderPrecomputedSummary(data) {
  const m = data.metrics || {};
  $('#trackedCount').textContent = number(m.tracked);
  $('#newToday').textContent = m.newToday == null ? '—' : number(m.newToday);
  $('#activityCoverage').textContent = m.pushes + '/' + m.tracked + ' 个仓库有已核验的推送时间';
  $('#weeklyStars').textContent = m.weeklyStars == null ? '待获得' : delta(m.weeklyStars);
  $('#growthCoverage').textContent = number(m.weekKnown) + ' / ' + number(m.tracked) + ' 个工程有完整历史' + (m.tracked ? ' · 覆盖 ' + (m.weekKnown / m.tracked * 100).toFixed(1) + '%' : '');
  $('#growthMetricLabel').textContent = '一周新增 Stars · 截至 ' + cutoffLabel(data.windowEnd);
  $('#mobileMetricSummary').textContent = compact(m.tracked) + ' 个工程 · 历史覆盖 ' + (m.tracked ? (m.weekKnown / m.tracked * 100).toFixed(1) : '0') + '%';
  $('#lastUpdated').textContent = m.lastUpdated ? timeAgo(m.lastUpdated) + '采样' : '采样时间未记录';
  $('#footerUpdated').textContent = validDate(m.lastUpdated) ? new Date(m.lastUpdated).toLocaleString('zh-CN', { hour12: false }) : '仅有历史日期，未记录准确时间';
  $('#sidebarUpdated').textContent = m.lastUpdated ? '最近采样 ' + timeAgo(m.lastUpdated) : '采样时间未记录';
  $('#sourceLabel').textContent = '已保存的 GitHub 快照';
  markup('#categoryTabs', [{ id: 'all', label: '全部', count: m.tracked ?? 0 }, ...(data.categories || [])].map(c => '<button class="category-tab ' + (c.id === S.category ? 'active' : '') + '" data-category="' + esc(c.id) + '" aria-pressed="' + (c.id === S.category) + '">' + esc(c.label) + ' <span>' + number(c.count) + '</span></button>').join(''));
}
// 榜单、年度榜与商机榜都来自预计算（global 视图），服务端精简模式与静态分块模式共用同一渲染。
function renderPrecomputedBoards(data) {
  const surgeConfig = SURGE_BOARDS.find(b => b.days === S.surgeDays) || SURGE_BOARDS[0];
  const surge = (data.boards.surge || []).find(b => b.days === S.surgeDays) || data.boards.surge?.[0];
  if (surge) renderBoard('#surgeBoardTable', '#surgeExpand', surge.projects || [], surgeConfig.field, S.expandedBoards.surge, surgeConfig.limit, empty('正在加载完整数据…'));
  const newConfig = NEW_GROWTH_BOARDS.find(b => b.days === S.newDays) || NEW_GROWTH_BOARDS[1];
  const growth = (data.boards.newGrowth || []).find(b => b.days === S.newDays) || data.boards.newGrowth?.[1];
  if (growth) renderBoard('#newBoardTable', '#newExpand', growth.projects || [], newConfig.field, S.expandedBoards.new, newConfig.limit, empty('正在加载完整数据…'));
  if (data.boards.yearly) renderYearly([], data.boards.yearly);
  if (data.boards.opportunity) markup('#opportunityTable', data.boards.opportunity.slice(0, 10).map((p, i) => row(p, i, 'opportunityScore', 'opportunity')).join(''));
}
function renderPrecomputed(data) {
  if (!data || data.schemaVersion !== 1 || !data.boards) return false;
  S.precomputed = data; S.precomputedWindowEnd = data.windowEnd || null;
  renderPrecomputedSummary(data);
  renderPrecomputedBoards(data);
  for (const panel of data.business || []) {
    const spec = BUSINESS_PANELS[panel.id];
    if (!spec) continue;
    markup('#' + spec.prefix + 'Table', directoryProjects(panel.projects || []).slice(0, PAGE_SIZE).map((p, i) => row(p, i, 'weekAdded', panel.id)).join('') || empty('正在加载完整数据…'));
    $('#' + spec.prefix + 'NavCount').textContent = number(panel.count);
    $('#' + spec.prefix + 'Count').textContent = '全部 ' + number(panel.count) + ' 个';
    $('#' + spec.prefix + 'Subtitle').textContent = '近三年创建 · 近两年有维护 · 共 ' + number(panel.count) + ' 个';
    $('#' + spec.prefix + 'Note').textContent = '预计算首屏：按共同截止日的 7 日新增排序，覆盖当前样本，不是 GitHub 全站。';
    $('#' + spec.prefix + 'PageStatus').textContent = panel.count ? '第 1 / ' + Math.max(1, Math.ceil(panel.count / PAGE_SIZE)) + ' 页' : '0 个工程';
  }
  $('#dataStatus').textContent = '已显示预计算首屏；正在加载完整数据…';
  return true;
}

const PRECOMPUTED_MAX_AGE_MS = 6 * 3600000;
const PRECOMPUTED_MAX_WINDOW_LAG_MS = 2 * 86400000;
// 与 src/data/precompute.mjs 的 isPrecomputedFresh 保持一致：过期的预计算宁可不显示，也不先给旧榜单再跳变。
function precomputedIsFresh(data, now = Date.now()) {
  const generated = Date.parse(data?.generatedAt || '');
  if (!Number.isFinite(generated) || now - generated > PRECOMPUTED_MAX_AGE_MS) return false;
  if (!data?.windowEnd) return true;
  const windowEnd = Date.parse(data.windowEnd);
  return Number.isFinite(windowEnd) && now - windowEnd <= PRECOMPUTED_MAX_WINDOW_LAG_MS;
}
async function applyPrecomputedFirst() {
  if (typeof fetch !== 'function') return null;
  try {
    const response = await fetch('./src/data/precomputed.json', { cache: 'no-cache' });
    if (!response.ok) return null;
    const data = await response.json();
    if (!precomputedIsFresh(data)) return null;
    return renderPrecomputed(data) ? data : null;
  } catch { return null; }
}

// 精简模式（静态部署回退）：预计算 + 目录（约 16.7 MB）即可渲染全部榜单、目录、业务面板；
// 不再下载 45 MB 全量 JSON。用户点击“刷新数据”时才进入完整模式（现有实时采样与历史合并流程）。
async function loadLiteData() {
  if (typeof fetch !== 'function') return false;
  try {
    const [precomputed, directory] = await Promise.all([
      fetch('./src/data/precomputed.json', { cache: 'no-cache' }).then(response => response.ok ? response.json() : null),
      fetch('./src/data/directory.json', { cache: 'no-cache' }).then(response => response.ok ? response.json() : null),
    ]);
    if (!precomputed || !directory || precomputed.schemaVersion !== 1 || directory.schemaVersion !== 1) return false;
    if (!Array.isArray(directory.projects) || !precomputedIsFresh(precomputed) || !precomputedIsFresh(directory)) return false;
    S.precomputed = precomputed;
    S.precomputedWindowEnd = precomputed.windowEnd || null;
    S.activityCache = emptyStarActivity();
    S.snapshot = {
      projects: directory.projects, history: {}, starActivity: S.activityCache,
      stats: precomputed.stats, categories: precomputed.categories, coverage: precomputed.coverage,
      fetchedAt: precomputed.fetchedAt, lastUpdated: precomputed.fetchedAt, source: precomputed.source, warning: null,
    };
    S.liteMode = true;
    S.serverLite = false;
    S.staticLite = false;
    S.serverBoards = null; S.serverDirectory = null; S.serverSeq += 1;
    renderAll();
    $('#dataStatus').textContent = '已加载精简数据（榜单 + 目录）；点击"刷新数据"获取完整样本与实时刷新。';
    return true;
  } catch { return false; }
}

/* ============================================================
 * 静态分块精简模式（目录/index.json + chunk-*.json）
 * ============================================================ */
// 静态部署没有本地 API：先取目录索引与第 0 块渲染首页，翻页只取所需块，搜索/领域筛选再补齐其余块；
// 目录再也不会在首屏下载 16.7 MB。任何一步缺失或损坏都回退 directory.json 精简模式，再失败才回退全量 JSON。
const STATIC_DIRECTORY_ROOT = './src/data/directory/';
function usableStaticIndex(index) {
  if (!index || index.schemaVersion !== 1 || !Array.isArray(index.chunks)) return false;
  if (!Number.isSafeInteger(index.total) || index.total < 0) return false;
  if (!Number.isSafeInteger(index.chunkSize) || index.chunkSize < 1 || index.chunkSize > 10000) return false;
  const expected = index.total === 0 ? 0 : Math.ceil(index.total / index.chunkSize);
  if (index.chunks.length !== expected) return false;
  for (let position = 0; position < index.chunks.length; position += 1) {
    const chunk = index.chunks[position];
    const count = position === index.chunks.length - 1 ? index.total - position * index.chunkSize : index.chunkSize;
    if (!chunk || typeof chunk.path !== 'string' || !/^chunk-\d{3,}\.json$/.test(chunk.path)) return false;
    if (chunk.count !== count) return false;
  }
  return true;
}
function usableStaticChunk(chunk, meta) {
  if (!Array.isArray(chunk) || chunk.length !== meta.count) return false;
  if (!chunk.every(project => project && typeof project.fullName === 'string')) return false;
  if (meta.first && chunk[0].fullName !== meta.first) return false;
  if (meta.last && chunk[chunk.length - 1].fullName !== meta.last) return false;
  return true;
}
function fetchStaticChunk(index, chunkIndex) {
  const cached = S.staticLiteChunks.get(chunkIndex);
  if (cached) return Promise.resolve(cached);
  const inflight = S.staticLiteInflight.get(chunkIndex);
  if (inflight) return inflight;
  const meta = index.chunks[chunkIndex];
  const request = (async () => {
    try {
      const response = await fetch(`${STATIC_DIRECTORY_ROOT}${meta.path}`, { cache: 'no-cache' });
      if (!response.ok) return null;
      const chunk = await response.json();
      if (!usableStaticChunk(chunk, meta)) return null;
      S.staticLiteChunks.set(chunkIndex, chunk);
      return chunk;
    } catch { return null; }
    finally { S.staticLiteInflight.delete(chunkIndex); }
  })();
  S.staticLiteInflight.set(chunkIndex, request);
  return request;
}
async function ensureStaticChunks(indices) {
  if (!S.staticLiteIndex) return false;
  const wanted = [...new Set(indices)].filter(index => index >= 0 && index < S.staticLiteIndex.chunks.length);
  const chunks = await Promise.all(wanted.map(index => fetchStaticChunk(S.staticLiteIndex, index)));
  return chunks.every(Boolean);
}
// 页 N 需要的块：全局顺序就在块内，一个页面可以跨多块。这里返回从第 0 块到目标页末块的连续前缀，
// 保证已加载块拼接后与全局目录同序；顺序翻页时前缀已缓存，只会补新块。
function staticPageChunkIndices(page) {
  const index = S.staticLiteIndex;
  if (!index || index.total === 0) return [];
  const offset = (page - 1) * PAGE_SIZE;
  const last = Math.min(offset + PAGE_SIZE, index.total) - 1;
  if (last < offset) return [];
  const lastChunk = Math.floor(last / index.chunkSize);
  const indices = [];
  for (let chunkIndex = 0; chunkIndex <= lastChunk; chunkIndex += 1) indices.push(chunkIndex);
  return indices;
}
function ensureStaticPageChunks(page) { return ensureStaticChunks(staticPageChunkIndices(page)); }
function loadedStaticProjects() {
  const index = S.staticLiteIndex;
  if (!index) return [];
  const list = [];
  for (let position = 0; position < index.chunks.length; position += 1) {
    const chunk = S.staticLiteChunks.get(position);
    if (chunk) list.push(...chunk);
  }
  return list;
}
function staticFilteredProjects() {
  const query = $('#searchInput').value.trim().toLowerCase();
  return directoryProjects(loadedStaticProjects().filter(project => project.availability === 'available' && matchesDirectoryFilters(project, query)));
}
// 后台/筛选时补齐剩余块：并发 3，失败不写缓存，下次可重试；同一时间只跑一个补齐任务。
function loadAllStaticChunks({ onProgress } = {}) {
  if (!S.staticLiteIndex) return Promise.resolve(false);
  if (S.staticLiteAll) return Promise.resolve(true);
  if (S.staticLitePrefetch) return S.staticLitePrefetch;
  const index = S.staticLiteIndex;
  const total = index.chunks.length;
  S.staticLitePrefetch = (async () => {
    let next = 0;
    let failed = false;
    const worker = async () => {
      while (!failed && next < total) {
        const chunkIndex = next;
        next += 1;
        if (S.staticLiteChunks.has(chunkIndex)) { onProgress?.(S.staticLiteChunks.size, total); continue; }
        const chunk = await fetchStaticChunk(index, chunkIndex);
        if (!chunk) { failed = true; return; }
        onProgress?.(S.staticLiteChunks.size, total);
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    S.staticLitePrefetch = null;
    if (failed) return false;
    S.staticLiteAll = true;
    if (S.staticLite) updateStaticStatus();
    return true;
  })();
  return S.staticLitePrefetch;
}
function scheduleStaticPrefetch() {
  if (!S.staticLite || S.staticLiteAll) return;
  const start = () => { if (S.staticLite) loadAllStaticChunks().catch(() => {}); };
  if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(start, { timeout: 2000 });
  else setTimeout(start, 0);
}
function updateStaticStatus() {
  const index = S.staticLiteIndex;
  if (!index) return;
  const loaded = S.staticLiteChunks.size;
  const chunks = index.chunks.length;
  $('#dataStatus').textContent = `精简目录按块加载（已加载 ${loaded}/${chunks} 块，共 ${number(index.total)} 个工程）。搜索与领域筛选只作用于目录；榜单、业务面板与指标仍为全局预计算视图。点击"刷新数据"获取完整样本与实时刷新。`;
}
function renderStaticBusiness() {
  for (const panel of S.precomputed?.business || []) {
    if (BUSINESS_PANELS[panel.id]) renderBusinessPanel(panel.id, panel);
  }
}
function renderStaticDirectory() {
  const index = S.staticLiteIndex;
  if (!index) return;
  const filtered = directoryFilterActive();
  if (filtered && !S.staticLiteAll) { $('#pageStatus').textContent = '正在加载目录分块…'; return; }
  const list = filtered ? staticFilteredProjects() : null;
  const total = filtered ? list.length : index.total;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  S.browsePage = Math.min(Math.max(S.browsePage, 1), pages);
  const offset = (S.browsePage - 1) * PAGE_SIZE;
  const browse = filtered ? list.slice(offset, offset + PAGE_SIZE) : loadedStaticProjects().slice(offset, offset + PAGE_SIZE);
  markup('#repositoryTable', browse.map((p, i) => row(p, offset + i, 'weekAdded')).join('') || empty('没有符合筛选条件的已收录工程。'));
  $('#browseCount').textContent = total ? `${offset + 1}–${offset + browse.length} / ${number(total)} 个` : '0 个工程';
  $('#pageStatus').textContent = `第 ${S.browsePage} / ${pages} 页`;
  $('#previousPage').disabled = S.browsePage <= 1;
  $('#loadMore').disabled = S.browsePage >= pages;
  $('#loadMore').hidden = pages <= 1;
  $('#previousPage').hidden = pages <= 1;
}
function staticLitePageProjects() {
  const index = S.staticLiteIndex;
  if (!index) return [];
  const filtered = directoryFilterActive();
  if (filtered && !S.staticLiteAll) return [];
  const list = filtered ? staticFilteredProjects() : loadedStaticProjects();
  return list.slice((S.browsePage - 1) * PAGE_SIZE, S.browsePage * PAGE_SIZE);
}
function renderStaticLite() {
  if (!S.precomputed || !S.staticLiteIndex) return;
  // 保留已展开的详情行，分块补齐/重绘后不丢失。
  $$('.repo-extra[open]').forEach(details => S.openRowDetails.add(details.dataset.key));
  renderPrecomputedSummary(S.precomputed);
  renderPrecomputedBoards(S.precomputed);
  renderStaticBusiness();
  renderStaticDirectory();
  $('#historyStatus').textContent = '静态精简模式使用已保存的官方历史；点击"刷新数据"重新获取。';
  $('#dataStatus').classList.remove('has-warning');
  $('#provenanceDetails').classList.remove('has-warning');
  $('#provenanceSummary').textContent = '数据范围与统计口径';
  updateStaticStatus();
}
// 启动/自动刷新：索引与当前页所需块可用才进入 static-lite，否则交给 directory.json 精简模式。
async function loadStaticLite(precomputed, { keepPage = false } = {}) {
  if (typeof fetch !== 'function' || !precomputedIsFresh(precomputed)) return false;
  try {
    const response = await fetch(`${STATIC_DIRECTORY_ROOT}index.json`, { cache: 'no-cache' });
    if (!response.ok) return false;
    const index = await response.json();
    if (!usableStaticIndex(index)) return false;
    if (!precomputedIsFresh({ generatedAt: index.generatedAt, windowEnd: index.windowEnd })) return false;
    S.staticLiteChunks = new Map(); S.staticLiteInflight = new Map(); S.staticLitePrefetch = null; S.staticLiteAll = index.total === 0;
    S.staticLiteIndex = index;
    // 先保证当前页可渲染（块比页面大时就是第 0 块；块更小时一页可能跨多块）；后台再补齐其余块。
    const pages = Math.max(1, Math.ceil(index.total / PAGE_SIZE));
    S.browsePage = keepPage ? Math.min(Math.max(S.browsePage, 1), pages) : 1;
    if (index.total > 0 && !(await ensureStaticPageChunks(S.browsePage))) {
      S.staticLiteIndex = null; S.staticLiteChunks = new Map(); S.staticLiteInflight = new Map();
      return false;
    }
    S.precomputed = precomputed;
    S.precomputedWindowEnd = precomputed.windowEnd || null;
    S.activityCache = emptyStarActivity();
    S.snapshot = null;
    S.staticLite = true; S.liteMode = false; S.serverLite = false;
    S.serverBoards = null; S.serverDirectory = null; S.serverSeq += 1;
    renderStaticLite();
    scheduleStaticPrefetch();
    return true;
  } catch { return false; }
}
async function reloadStaticLite() {
  if (!S.staticLite || typeof fetch !== 'function') return false;
  try {
    const response = await fetch('./src/data/precomputed.json', { cache: 'no-cache' });
    if (!response.ok) return false;
    const precomputed = await response.json();
    if (!precomputedIsFresh(precomputed)) return false;
    const loaded = await loadStaticLite(precomputed, { keepPage: true });
    if (!loaded) return false;
    // 自动刷新后恢复筛选视图：重新补齐所有块再按当前筛选重绘。
    if (directoryFilterActive()) { await loadAllStaticChunks(); renderStaticLite(); }
    return true;
  } catch { return false; }
}
async function changeStaticPage(direction) {
  const index = S.staticLiteIndex;
  if (!index) return;
  const filtered = directoryFilterActive();
  if (filtered && !S.staticLiteAll) {
    const loaded = await loadAllStaticChunks();
    if (!loaded) { $('#pageStatus').textContent = '目录分块暂不可用，保留当前页。'; return; }
  }
  const pages = filtered
    ? Math.max(1, Math.ceil(staticFilteredProjects().length / PAGE_SIZE))
    : Math.max(1, Math.ceil(index.total / PAGE_SIZE));
  const target = S.browsePage + direction;
  if (target < 1 || target > pages) return;
  const seq = ++S.serverSeq;
  const ok = filtered || await ensureStaticPageChunks(target);
  if (seq !== S.serverSeq || !S.staticLite) return;
  if (!ok) { $('#pageStatus').textContent = '目录分块暂不可用，保留当前页。'; return; }
  S.browsePage = target;
  renderStaticDirectory();
  updateStaticStatus();
  $('#directory').scrollIntoView?.({ block: 'start' });
  $('#directory').focus({ preventScroll: true });
}

/* ============================================================
 * 服务端精简模式（/api/boards + /api/directory）
 * ============================================================ */
// 本地 API 可用时不下载 directory.json：榜单/业务由 /api/boards 现算，目录只按页取 /api/directory，
// 浏览器不保存全量 projects。分页、搜索与领域筛选都改为重新请求接口。
const SERVER_LITE_STATUS = '已加载服务端精简数据（榜单 + 目录 API）；点击"刷新数据"获取完整样本与实时刷新。';
function filterQuery() {
  // 手写查询串而不是 URLSearchParams：精简模式的启动流程也要在无 Web API 的测试环境中可运行。
  return `category=${encodeURIComponent(S.category)}&query=${encodeURIComponent($('#searchInput').value.trim())}`;
}
const directoryUrl = (page) => `./api/directory?page=${page}&pageSize=${PAGE_SIZE}&${filterQuery()}`;
const boardsUrl = () => `./api/boards?${filterQuery()}`;
async function fetchApiJson(url) {
  try {
    const response = await fetch(url, { cache: 'no-cache' });
    if (!response.ok) return null;
    return await response.json();
  } catch { return null; }
}
function usableDirectoryPage(data) {
  return Boolean(data) && data.schemaVersion === 1 && Array.isArray(data.projects)
    && Number.isSafeInteger(data.total) && Number.isSafeInteger(data.page) && Number.isSafeInteger(data.pageSize)
    && Number.isSafeInteger(data.pages) && data.page >= 1 && data.pageSize >= 1 && data.pages >= 1;
}
function usableBoards(data) {
  return Boolean(data) && data.schemaVersion === 1 && Array.isArray(data.surgeBoards)
    && Array.isArray(data.newGrowthBoards) && Array.isArray(data.yearlyTop30)
    && Array.isArray(data.opportunity) && Array.isArray(data.business);
}
async function loadServerLite(precomputed) {
  if (typeof fetch !== 'function' || !precomputed || !precomputedIsFresh(precomputed)) return false;
  const [directory, boards] = await Promise.all([fetchApiJson(directoryUrl(1)), fetchApiJson(boardsUrl())]);
  if (!usableDirectoryPage(directory) || !usableBoards(boards)) return false;
  if (!precomputedIsFresh({ generatedAt: directory.generatedAt, windowEnd: directory.windowEnd })) return false;
  S.precomputed = precomputed;
  S.precomputedWindowEnd = precomputed.windowEnd || null;
  S.activityCache = emptyStarActivity();
  S.snapshot = null;
  S.serverLite = true;
  S.liteMode = false;
  S.staticLite = false;
  S.serverBoards = boards;
  S.serverDirectory = directory;
  S.browsePage = directory.page;
  S.serverSeq += 1;
  renderServerLite();
  return true;
}
// 接口已按页面同一套规则排序并裁掉 rank；行号仍由 row(index) 现算。
function renderServerRankings() {
  const boards = S.serverBoards || {};
  const surgeConfig = SURGE_BOARDS.find(b => b.days === S.surgeDays) || SURGE_BOARDS[0];
  const surge = (boards.surgeBoards || []).find(b => b.days === S.surgeDays) || boards.surgeBoards?.[0];
  if (surge) renderSurgeBoard(surge, surgeConfig, empty('当前筛选下还没有历史完整的工程。', '暂无历史完整的工程'));
  const newConfig = NEW_GROWTH_BOARDS.find(b => b.days === S.newDays) || NEW_GROWTH_BOARDS[1];
  const board = (boards.newGrowthBoards || []).find(b => b.days === S.newDays) || boards.newGrowthBoards?.[0];
  if (board) renderNewBoard(board, newConfig, empty('当前筛选下还没有历史完整的新建工程。', '暂无匹配的新建工程'));
}
function renderServerDirectory() {
  const directory = S.serverDirectory;
  if (!directory) return;
  const browse = directory.projects || [];
  S.browsePage = directory.page;
  const offset = (directory.page - 1) * directory.pageSize;
  markup('#repositoryTable', browse.map((p, i) => row(p, offset + i, 'weekAdded')).join('') || empty('没有符合筛选条件的已收录工程。'));
  $('#browseCount').textContent = directory.total ? `${offset + 1}–${offset + browse.length} / ${number(directory.total)} 个` : '0 个工程';
  $('#pageStatus').textContent = `第 ${directory.page} / ${directory.pages} 页`;
  $('#previousPage').disabled = directory.page <= 1;
  $('#loadMore').disabled = directory.page >= directory.pages;
  $('#loadMore').hidden = directory.pages <= 1;
  $('#previousPage').hidden = directory.pages <= 1;
}
function renderServerBusiness() {
  for (const panel of S.serverBoards?.business || []) {
    if (BUSINESS_PANELS[panel.id]) renderBusinessPanel(panel.id, panel);
  }
}
function renderServerLite() {
  if (!S.precomputed || !S.serverBoards || !S.serverDirectory) return;
  // 保留已展开的详情行，接口到达后重绘不丢失。
  $$('.repo-extra[open]').forEach(details => S.openRowDetails.add(details.dataset.key));
  renderPrecomputedSummary(S.precomputed);
  renderServerRankings();
  if (S.serverBoards.yearlyTop30) renderYearly([], S.serverBoards.yearlyTop30);
  markup('#opportunityTable', (S.serverBoards.opportunity || []).slice(0, 10).map((p, i) => row(p, i, 'opportunityScore', 'opportunity')).join('') || empty('研究评分所需的增长或活跃度数据不足，暂不排名。', '等待完整研究数据'));
  renderServerBusiness();
  renderServerDirectory();
  $('#historyStatus').textContent = '服务端精简模式使用已保存的官方历史；点击"刷新数据"重新获取。';
  $('#dataStatus').textContent = SERVER_LITE_STATUS;
  $('#dataStatus').classList.remove('has-warning');
  $('#provenanceDetails').classList.remove('has-warning');
  $('#provenanceSummary').textContent = '数据范围与统计口径';
}
// 筛选变化（搜索/领域）只重新取当前页目录与榜单，不重新下载整份数据。
async function loadServerView({ boards = false } = {}) {
  if (!S.serverLite) return false;
  const seq = ++S.serverSeq;
  const [directory, nextBoards] = await Promise.all([
    fetchApiJson(directoryUrl(S.browsePage)),
    boards ? fetchApiJson(boardsUrl()) : null,
  ]);
  if (seq !== S.serverSeq || !S.serverLite) return false;
  const directoryOk = usableDirectoryPage(directory);
  const boardsOk = boards && usableBoards(nextBoards);
  if (!directoryOk && !boardsOk) { $('#pageStatus').textContent = '服务端接口暂不可用，保留当前页。'; return false; }
  if (directoryOk) { S.serverDirectory = directory; S.browsePage = directory.page; }
  if (boardsOk) S.serverBoards = nextBoards;
  renderServerLite();
  return true;
}
async function changeServerPage(direction) {
  const target = S.browsePage + direction;
  if (target < 1) return;
  const seq = ++S.serverSeq;
  const directory = await fetchApiJson(directoryUrl(target));
  if (seq !== S.serverSeq || !S.serverLite) return;
  if (!usableDirectoryPage(directory)) { $('#pageStatus').textContent = '服务端接口暂不可用，保留当前页。'; return; }
  S.serverDirectory = directory;
  S.browsePage = directory.page;
  renderServerDirectory();
  $('#directory').scrollIntoView?.({ block: 'start' });
  $('#directory').focus({ preventScroll: true });
}
// 事件入口：服务端精简模式请求接口，静态分块模式补齐目录块，其余模式沿用本地快照重绘。
async function refreshView({ boards = false } = {}) {
  if (S.serverLite) return loadServerView({ boards });
  if (S.staticLite) {
    if (directoryFilterActive() && !S.staticLiteAll) {
      $('#pageStatus').textContent = '正在加载目录分块…';
      const loaded = await loadAllStaticChunks({ onProgress: (done, total) => { $('#dataStatus').textContent = `精简目录按块加载：正在加载目录分块（${done}/${total}）…`; } });
      if (!loaded) { $('#pageStatus').textContent = '目录分块暂不可用，保留当前内容。'; updateStaticStatus(); return false; }
    }
    renderStaticLite();
    return true;
  }
  renderAll();
  return true;
}
function renderView() {
  if (S.serverLite) renderServerLite();
  else if (S.staticLite) renderStaticLite();
  else renderAll();
}

window.githubPulse = { getSnapshot: () => S.snapshot, getMode: () => S.serverLite ? 'server-lite' : S.staticLite ? 'static-lite' : S.liteMode ? 'lite' : 'full', refresh, setToken };
try {
  const precomputed = await applyPrecomputedFirst();
  S.liteMode = false;
  S.staticLite = false;
  // 有本地 API 时优先服务端精简模式；静态部署回退按块目录；再回退目录文件精简模式；最后才全量加载。
  if (!(await loadServerLite(precomputed)) && !(await loadStaticLite(precomputed)) && !(await loadLiteData())) {
    S.snapshot = await loadDashboardData(); S.precomputedWindowEnd = null; renderAll();
  }
  // 快照就绪后再定位深链接，避免占位内容被榜单撑开后锚点偏移。
  alignInitialNavigation();
} catch (error) { S.warning = `快照加载失败：${error.message}`; }
if (!S.liteMode && !S.serverLite && !S.staticLite) refresh({ silent: true });
setInterval(() => { if (!document.hidden) { if (S.serverLite) loadServerView({ boards: true }); else if (S.staticLite) reloadStaticLite(); else if (S.liteMode) loadLiteData(); else refresh({ silent: true }); } }, 30 * 60000);
setInterval(() => { if (S.snapshot && !S.busy) renderAll(); }, 60000);

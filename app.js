import { CATEGORY_META, NEW_GROWTH_BOARDS, SURGE_BOARDS, growthWindowEnd, selectNewProjectGrowth, selectSurgeProjects, selectYearlyTop30, discoverySearchPlan, assembleSnapshot, fetchGitHubProjects, fetchPublicReadme, fetchReadmeExcerpt, loadDashboardData, translateProjects, translateText, refreshStarActivity, mergeStarActivity, mergeRepositoryStates, emptyStarActivity } from './src/data/github-data.js';
import { BUSINESS_VERTICALS, BUSINESS_VERTICAL_BY_ID, businessMaintenanceLabel, businessWindowLabel, selectBusinessProjects } from './src/data/business-verticals.js';
import { pushDates, selectDailyPushes } from './src/data/push-activity.js';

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
  view: 'surging',
  category: 'all',
  browsePage: 1,
  businessPages: { ecommerce: 1, livecommerce: 1 },
  activityLimit: 5,
  nextActivityLimit: 5,
  activityDate: null,
  activityToday: null,
  recent: null,
  expandedBoards: { surge: false, new: false },
  openRowDetails: new Set(),
  readmes: new Map(),
  summaries: new Map(),
  visibleSummaries: new Map(),
  activeSummaries: 0,
  surgeDays: 7,
  newDays: 7,
  selectedYear: null,
  yearlyGroups: [],
  busy: false,
  warning: '',
  toastTimer: undefined,
  liveCount: 0,
  token: '',
  retryHistoryWithNewToken: false,
  activityLoading: false,
  activityCache: emptyStarActivity(),
  discoveryYearCursor: 0,
  searchTimer: undefined,
  liteMode: false,
  serverLite: false,
  serverBoards: null,
  serverDirectory: null,
  serverSeq: 0,
  serverPublishedAt: 0,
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
function markup(selector, html) {
  const element = $(selector);
  if (renderedMarkup.get(element) === html) return;
  if (summaryObserver) for (const node of element.querySelectorAll('.repo-summary')) {
    summaryObserver.unobserve(node);
    cancelSummary(node);
  }
  element.innerHTML = html;
  renderedMarkup.set(element, html);
  if (summaryObserver) for (const node of element.querySelectorAll('.repo-summary')) summaryObserver.observe(node);
}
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
// 只解释仓库自己标注的主题，不把标签推断为已实现的功能或兼容性承诺。
const TOPIC_LABELS = new Map(Object.entries({
  'ai-agents': 'AI 智能体', 'ai-agent': 'AI 智能体', 'agent-skills': '智能体技能', 'coding-agent': '编程智能体',
  'agent-orchestration': '智能体编排', 'multi-agent': '多智能体', llm: '大语言模型', rag: '检索增强生成',
  'local-llm': '本地大模型', 'prompt-engineering': '提示词工程', 'text-to-speech': '语音合成',
  'browser-automation': '浏览器自动化', 'web-scraping': '网页采集', 'data-extraction': '数据提取',
  'chrome-extension': 'Chrome 扩展', 'desktop-app': '桌面应用', 'cross-platform': '跨平台',
  'local-first': '本地优先', 'self-hosted': '自托管', cli: '命令行工具', tui: '终端界面',
  'developer-tools': '开发者工具', 'awesome-list': '资源清单', 'live-commerce': '直播电商',
  'e-commerce': '电子商务', 'shopping-cart': '购物车', 'order-management': '订单管理',
  'claude-code': 'Claude Code', 'mcp-server': 'MCP 服务端', mcp: 'MCP', react: 'React', nextjs: 'Next.js',
  docker: 'Docker', kubernetes: 'Kubernetes', android: 'Android', ios: 'iOS', macos: 'macOS', linux: 'Linux',
}));

function repoIntro(project) {
  // 持久化译文存在 descriptionZh，即时翻译把原文移到 originalDescription。
  const original = project.originalDescription?.trim() || project.description?.trim() || '';
  const description = project.descriptionZh?.trim() || project.description?.trim() || original;
  const lowerDescription = description.toLowerCase();
  const topics = [...new Set((project.topics || []).map(topic => topic.trim().toLowerCase()).filter(Boolean))];
  const omitted = new Set(['open-source', 'ai', project.name?.toLowerCase(), project.language?.toLowerCase()]);
  const labels = topics.filter(topic => !omitted.has(topic)).map(topic => TOPIC_LABELS.get(topic) || topic);
  const preview = [...new Set(labels)].filter(label => !lowerDescription.includes(label.toLowerCase())).slice(0, 4);
  return { description, original: description !== original ? original : '', preview, topics };
}

// 仅为进入视口的工程请求摘要，折叠的年度榜、未翻到的目录页不消耗模型名额。
function cancelSummary(node) {
  clearTimeout(S.visibleSummaries.get(node));
  S.visibleSummaries.delete(node);
}

const summaryObserver = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) {
    cancelSummary(target);
    if (!isIntersecting || S.view === 'overview' || target.closest?.('[hidden]')) continue;
    // 跳转锚点或快速滚动时，略过只在屏幕上短暂闪过的仓库。
    S.visibleSummaries.set(target, setTimeout(() => {
      S.visibleSummaries.set(target, null);
      drainSummaries();
    }, 220));
  }
}) : null;
if (summaryObserver) document.addEventListener('visibilitychange', drainSummaries);

async function loadSummary(fullName) {
  const response = await fetch(`./api/readme-summary?repo=${encodeURIComponent(fullName)}`, {
    headers: { 'X-Pulse-Summary': '1' }, credentials: 'omit', signal: AbortSignal.timeout(36000),
  });
  if (response.status === 204) return null;
  if (response.ok && response.headers.get('content-type')?.includes('application/json')) return response.json();
  if (!response.ok && response.status !== 404) throw new Error('摘要服务暂不可用');
  // 纯静态托管或完整模式下刚发现的仓库，不在浏览器中使用模型密钥。
  const { summarizeByExtraction } = await import('./src/data/project-summary.js');
  return summarizeByExtraction(await fetchPublicReadme(fullName), fullName.split('/')[1]);
}

function summaryMarkup(summary) {
  if (!summary) return '';
  const list = items => Array.isArray(items) ? items.filter(item => typeof item === 'string').join(' · ') : '';
  const fields = [
    ['purpose', '工程用途', summary.purpose],
    ['features', '核心功能', list(summary.features)],
    ['scenarios', '适用场景', list(summary.scenarios)],
  ];
  return fields.filter(([, , value]) => typeof value === 'string' && value.trim())
    .map(([field, label, value]) => `<dt>${label}</dt><dd data-field="${field}">${esc(value)}</dd>`).join('');
}

async function fillSummary(node) {
  const { project, version } = node.dataset;
  let entry = S.summaries.get(version);
  if (!entry || entry.until <= Date.now()) {
    entry = { until: Infinity };
    entry.request = loadSummary(project).catch(() => null).then(summary => {
      entry.until = Date.now() + (summary?.purpose ? 30 * 60000 : 60000);
      return summary;
    });
    S.summaries.set(version, entry);
  }
  const source = node.parentElement.querySelector('.summary-source');
  const waiting = setTimeout(() => { if (!node.innerHTML) source.textContent = '正在整理 README…'; }, 350);
  const summary = await entry.request;
  clearTimeout(waiting);
  if (!node.isConnected) return;
  source.textContent = '';
  if (!summary) return;
  node.innerHTML = summaryMarkup(summary);
  if (!node.innerHTML) return;
  source.textContent = summary.source === 'deepseek' ? 'DeepSeek 总结' : summary.source === 'reviewed' ? 'README 摘要 · 已校对' : 'README 提取';
}

function drainSummaries() {
  if (document.hidden || S.view === 'overview') return;
  for (const [node, timer] of S.visibleSummaries) {
    if (S.activeSummaries >= 2) break;
    if (timer !== null) continue;
    S.visibleSummaries.delete(node);
    if (!node.isConnected || node.closest?.('[hidden]')) continue;
    S.activeSummaries++;
    fillSummary(node).finally(() => { S.activeSummaries--; drainSummaries(); });
  }
}

function row(project, index, field = 'stars', scope = 'directory') {
  const detailKey = `${scope}:${project.fullName}`;
  const growth = ['weekStars', 'monthStars', 'threeDayAdded', 'weekAdded', 'monthAdded'].includes(field);
  const created = validDate(project.createdAt) ? `创建于 ${project.createdAt.slice(0, 10)}` : '创建日期待核验';
  const sampled = field.endsWith('Added') && validDate(project.activityWindowEnd)
    ? `GitHub 历史 · ${timeAgo(project.activityFetchedAt)} · 统计截至 ${cutoffLabel(project.activityWindowEnd)}`
    : validDate(project.fetchedAt) ? `仓库采样于 ${timeAgo(project.fetchedAt)}` : project.sampleDate ? `${project.sampleDate} 快照` : '采样时间未知';
  const license = project.license && project.license !== 'NOASSERTION' ? project.license : '许可证未知';
  const risk = project.licenseRisk === 'unknown' || project.licenseRisk === 'risky';
  const intro = repoIntro(project);
  const version = [project.fullName, project.createdAt, project.pushedAt].join('|');
  const excerpt = S.readmes.get(version)?.text;
  const fallback = excerpt ? `README 摘录 · ${excerpt}` : `${created}，仓库未填写简介。`;
  const originalTooltip = intro.original ? ` title="${esc(intro.original)}"` : '';
  const pushed = scope !== 'activity' && validDate(project.pushedAt)
    ? `<span class="repo-push">最近推送 ${esc(project.pushedAt.slice(0, 10))}</span>` : '';
  const categoryChip = project.categoryLabel
    ? `<span class="category-chip"${project.categorySource === 'readme' ? ' title="根据 README 自动补齐分类"' : ''} style="--category-color:${esc(project.categoryColor)}">${esc(project.categoryLabel)}</span>` : '';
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
    <div class="repo-details">
      <div class="repo-name"><a class="repo-link" href="${esc(safeUrl(project))}" target="_blank" rel="noopener noreferrer">${esc(project.fullName)}</a>${accel}</div>
      <dl class="repo-summary" data-project="${esc(project.fullName)}" data-version="${esc(version)}"></dl>
      <div class="repo-desc"${originalTooltip}${intro.description ? '' : ' data-missing'}>${esc(intro.description || fallback)}</div>
      ${intro.preview.length ? `<div class="repo-topics"><span>仓库主题</span>${esc(intro.preview.join(' · '))}</div>` : ''}
      <div class="repo-meta">${businessChip}${categoryChip}<span class="lang-chip">${esc(project.language || '未知语言')}</span><span class="license-chip ${risk ? 'risky' : ''}">${esc(license)}</span>${pushed}${intro.original ? '<span class="desc-source">机器翻译</span>' : ''}<span class="summary-source"></span></div>
      <details class="repo-extra" data-project="${esc(project.fullName)}" data-key="${esc(detailKey)}"${S.openRowDetails.has(detailKey) ? ' open' : ''}>
        <summary aria-label="${esc(project.fullName)} 的工程详情与 README">工程详情与 README${icon('chevron')}</summary>
        <div class="repo-extra-body">
          <div class="readme-head"><strong>README 摘录</strong><button class="readme-translate" type="button" hidden>翻译摘录</button><a href="${esc(safeUrl(project))}#readme" target="_blank" rel="noopener noreferrer">查看全文 ↗</a></div>
          <p class="repo-readme" role="status">正在读取公开 README…</p>
          ${intro.original ? `<p class="repo-original"><span>简介原文</span>${esc(intro.original)}</p>` : ''}
          ${intro.topics.length ? `<p class="repo-topics"><span>全部主题</span>${esc(intro.topics.join(' · '))}</p>` : ''}
          ${categoryTags ? `<div class="repo-meta">相关领域 ${categoryTags}</div>` : ''}
          <p class="repo-signals">${esc(created)} · ${esc(sampled)} · Forks ${number(project.forks)}</p>
        </div>
      </details>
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
const pushClock = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
function selectActivityDate(date) {
  if (date === S.activityDate) return;
  S.activityDate = date;
  S.activityLimit = S.nextActivityLimit = 5;
  S.recent = null;
  $('#activityExpand').hidden = true;
  $('#activitySubtitle').textContent = '北京时间 · 正在读取推送记录…';
  markup('#activityList', '');
}
function renderActivityTabs() {
  const dates = pushDates();
  // 跟随“今天”跨过零点，手动选择的往日则保留到移出七天范围。
  if (S.activityDate === S.activityToday || !dates.includes(S.activityDate)) selectActivityDate(dates[0]);
  S.activityToday = dates[0];
  const date = S.activityDate;
  $('#activityTitle').textContent = `${Number(date.slice(5, 7))} 月 ${Number(date.slice(8))} 日代码更新`;
  markup('#activityTabs', dates.map((day, i) => {
    const label = i === 0 ? '今天' : day.slice(5).replace('-', '/');
    return `<button type="button" class="category-tab${day === date ? ' active' : ''}" data-date="${day}" title="${day}" aria-label="${day}${i === 0 ? ' 今天' : ''}" aria-controls="activityList" aria-pressed="${day === date}">${label}</button>`;
  }).join(''));
  return date;
}
function renderActivity(list, date) {
  const recent = selectDailyPushes(list, date);
  renderRecentRows(recent, recent.length);
}
function renderRecentRows(recent, total) {
  S.nextActivityLimit = S.activityLimit >= total ? 5 : S.activityLimit + 30;
  $('#activitySubtitle').textContent = `北京时间 · 共 ${number(total)} 个工程`;
  markup('#activityList', recent.slice(0, S.activityLimit).map((p, i) => {
    const at = p.activityPushedAt;
    return `<div class="activity-item" data-pushed-at="${esc(at)}">${row(p, i, 'stars', 'activity')}<span class="activity-time">当日推送 <time datetime="${esc(at)}">${pushClock.format(Date.parse(at))}</time></span></div>`;
  }).join('') || empty(`当前筛选范围内未采集到 ${S.activityDate} 的代码推送。`, '当天暂无推送记录'));
  const button = $('#activityExpand');
  button.disabled = false;
  button.hidden = total <= 5;
  button.textContent = S.activityLimit >= total ? '收起' : `再显示 ${Math.min(30, total - S.activityLimit)} 个`;
}
// 仅在每日更新页读取最近推送，分页独立于工程目录。
async function loadRecentActivity(list) {
  if (S.view !== 'activity') return;
  const date = renderActivityTabs();
  const button = $('#activityExpand');
  const unavailable = () => {
    S.nextActivityLimit = S.activityLimit;
    $('#activitySubtitle').textContent = '北京时间 · 推送记录暂时无法加载';
    if (!S.recent?.items.length) markup('#activityList', empty('暂时无法读取每日更新，请稍后重试。', '更新明细不可用'));
    button.disabled = false;
    button.hidden = false;
    button.textContent = '重试';
  };
  if (S.staticLite) {
    const index = S.staticLiteIndex;
    const loaded = await loadAllStaticChunks();
    if (S.view !== 'activity' || date !== S.activityDate || !S.staticLite || index !== S.staticLiteIndex) return;
    if (loaded) renderActivity(loadedStaticProjects(), date); else unavailable();
    return;
  }
  if (!S.serverLite) {
    if (S.snapshot) renderActivity(list ?? projects(), date);
    return;
  }
  const query = filterQuery();
  if (!S.recent || S.recent.boards !== S.serverBoards || S.recent.query !== query || S.recent.date !== date) {
    S.recent = { boards: S.serverBoards, query, date, page: 0, items: [], total: Infinity };
    button.hidden = true;
    $('#activitySubtitle').textContent = '北京时间 · 正在读取推送记录…';
    markup('#activityList', '');
  }
  const recent = S.recent;
  if (recent.loading) return;
  recent.loading = true;
  button.disabled = true;
  try {
    while (recent.items.length < Math.min(S.activityLimit, recent.total)) {
      const data = await fetchApiJson(`./api/directory?sort=recent&date=${date}&page=${recent.page + 1}&pageSize=35&${query}`);
      if (S.view !== 'activity' || recent !== S.recent || !S.serverLite || query !== filterQuery()) return;
      if (!usableDirectoryPage(data) || data.sort !== 'recent' || data.date !== date || data.page !== recent.page + 1 ||
          data.projects.some(p => !validDate(p.activityPushedAt)) ||
          (!data.projects.length && data.total > recent.items.length)) return unavailable();
      recent.items.push(...data.projects);
      recent.total = data.total;
      recent.page++;
    }
    renderRecentRows(recent.items, recent.total);
  } finally { recent.loading = false; }
}
function renderCategories(all) {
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
  $(`#${prefix}Subtitle`).textContent = '近三年创建 · 近两年有维护';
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
  renderYearly(selectYearlyTop30(S.snapshot, { category: S.category, query: $('#searchInput').value }));
  renderDirectory(list);
}
function renderYearly(groups) {
  S.yearlyGroups = groups;
  const currentYear = new Date().getUTCFullYear();
  const active = groups.find(g => g.year === S.selectedYear) ?? groups.find(g => g.year === currentYear) ?? groups[0];
  markup('#yearlyTabs', groups.map(({ year }) =>
    `<button type="button" class="category-tab${year === active.year ? ' active' : ''}" data-year="${esc(year)}" aria-controls="yearlyBoard" aria-pressed="${year === active.year}">${esc(year)} 年</button>`
  ).join(''));
  if (!active) {
    $('#yearlyTitle').textContent = '按创建年份排名';
    $('#yearlySubtitle').textContent = '暂无年度数据';
    markup('#yearlyBoard', empty('当前快照没有年度榜单。'));
    return;
  }
  const { year, projects, coverage: { candidates, eligible } } = active;
  $('#yearlyTitle').textContent = `${year} 年新建工程`;
  $('#yearlySubtitle').textContent = `按累计 Stars 排序 · ${number(eligible)} / ${number(candidates)} 个可排名`
    + (candidates > eligible ? ` · ${number(candidates - eligible)} 个待补` : '');
  const rows = projects.map((p, index) => row(p, index, 'stars', `year-${year}`)).join('');
  markup('#yearlyBoard', `<div class="yearly-group" data-year="${esc(year)}">${rows || empty(`${year} 年暂无符合筛选且创建日期与总 Stars 已核验的工程。`)}</div>`);
}
function renderAll() {
  if (!S.snapshot) return;
  // 原生 details 的 toggle 事件可能晚于数据进度回调，直接保留当前展开状态。
  S.openRowDetails.clear();
  $$('.repo-extra[open]').forEach(details => S.openRowDetails.add(details.dataset.key));
  const focusedDetails = document.activeElement?.closest?.('.repo-extra');
  const focusedProject = focusedDetails?.dataset.project;
  const focusedRegion = focusedDetails?.closest('.ranking-table, .activity-list')?.id;
  S.activityCache = mergeStarActivity(S.activityCache, S.snapshot.starActivity);
  S.snapshot = assembleSnapshot(S.snapshot.projects, { history: S.snapshot.history, starActivity: S.activityCache, fetchedAt: S.snapshot.lastUpdated, source: S.snapshot.source, coverage: S.snapshot.coverage, warning: S.snapshot.warning });
  S.activityCache = S.snapshot.starActivity;
  const all = S.snapshot.projects.filter((p) => p.availability === 'available');
  const list = projects();
  renderMetrics(all); renderCategories(all); void loadRecentActivity(list); renderRankings(list); renderBusiness();
  if (focusedRegion && focusedProject) $$(`#${focusedRegion} .repo-extra`).find(details => details.dataset.project === focusedProject)?.querySelector('summary')?.focus({ preventScroll: true });
}

/* ============================================================
 * 数据刷新
 * ============================================================ */
async function refresh({ silent = false } = {}) {
  if (S.busy) return;
  S.liteMode = false;
  S.serverLite = false;
  S.staticLite = false;
  S.recent = null;
  syncViewControls();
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
$('#searchInput').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') $$(`#${S.view} .repo-link`).find(link => link.getClientRects().length)?.click();
});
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
$('#activityTabs').addEventListener('click', event => {
  const date = event.target.closest('[data-date]')?.dataset.date;
  if (!date || date === S.activityDate || !pushDates().includes(date)) return;
  selectActivityDate(date);
  const pending = loadRecentActivity();
  $('#activityTabs [aria-pressed="true"]')?.focus({ preventScroll: true });
  return pending;
});
function checkActivityDay() {
  if (!document.hidden && S.view === 'activity' && S.activityToday !== pushDates()[0]) void loadRecentActivity();
}
document.addEventListener('visibilitychange', checkActivityDay);
$('#activityExpand').addEventListener('click', () => {
  S.activityLimit = S.nextActivityLimit;
  return loadRecentActivity();
});
$('#yearlyTabs').addEventListener('click', event => {
  const button = event.target.closest('[data-year]');
  if (!button) return;
  const year = Number(button.dataset.year);
  if (!S.yearlyGroups.some(group => group.year === year)) return;
  S.selectedYear = year;
  renderYearly(S.yearlyGroups);
  $('#yearlyTabs [aria-pressed="true"]')?.focus({ preventScroll: true });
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
async function showReadme(details) {
  const { project, key } = details.dataset;
  const output = details.querySelector('.repo-readme');
  const button = details.querySelector('.readme-translate');
  if (output.dataset.loaded) return;
  // 同一仓库可能同时出现在榜单和目录。共享正在进行的请求，重绘后也能复用。
  const version = details.parentElement?.querySelector('.repo-summary')?.dataset?.version || project;
  let entry = S.readmes.get(version);
  if (!entry) {
    const summary = S.summaries.get(version);
    const request = Promise.resolve(summary?.request).then(result => result?.excerpt ?? fetchReadmeExcerpt(project)).catch(() => {
      setTimeout(() => S.readmes.delete(version), 60000);
      return null;
    });
    entry = { request, translatedKeys: new Set() };
    S.readmes.set(version, entry);
  }
  const text = await entry.request;
  if (text === null) {
    output.textContent = '暂时无法读取 README，可前往 GitHub 查看或稍后重试。';
    return;
  }
  output.dataset.loaded = 'true';
  output.textContent = text || '未找到可摘录的 README 正文。';
  if (!text) return;
  entry.text = text;
  const missing = details.parentElement?.querySelector('.repo-desc[data-missing]');
  if (missing) missing.textContent = `README 摘录 · ${text}`;
  // 英文正文中偶尔含有中文项目名或导航文字，此时仍提供翻译。
  if ((text.match(/\p{Script=Han}/gu)?.length || 0) > text.length * 0.15) return;

  // 只在点击时发送摘录。译文按仓库复用，各行单独记住用户选择的语言。
  button.hidden = false;
  async function displayTranslation() {
    button.disabled = true;
    button.textContent = '翻译中…';
    try {
      const translation = await entry.translation;
      if (!translation || translation === text) throw new Error('未返回译文');
      output.textContent = translation;
      button.textContent = '机器翻译 · 查看原文';
    } catch {
      entry.translation = null;
      entry.translatedKeys.clear();
      button.textContent = '重试翻译';
      toast('摘录翻译暂不可用，已保留原文。');
    } finally {
      button.disabled = false;
    }
  }
  button.onclick = () => {
    if (entry.translatedKeys.delete(key)) {
      output.textContent = text;
      button.textContent = '翻译摘录';
      return;
    }
    entry.translatedKeys.add(key);
    entry.translation ||= translateText(text, { skipChinese: false });
    return displayTranslation();
  };
  if (entry.translatedKeys.has(key)) await displayTranslation();
}

document.addEventListener('toggle', (event) => {
  const details = event.target;
  if (details.matches?.('.repo-extra')) {
    if (details.open) {
      S.openRowDetails.add(details.dataset.key);
      showReadme(details);
    } else S.openRowDetails.delete(details.dataset.key);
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
 * 导航：每个地址只显示一个板块，切换时保留原有列表、分页和展开状态。
 * ============================================================ */
const views = {
  surging: { label: '飙升榜', group: '工作空间', kicker: 'STAR GROWTH' },
  rankings: { label: '新建工程榜', group: '工作空间', kicker: 'NEW PROJECTS' },
  directory: { label: '工程目录', group: '工作空间', kicker: 'PROJECT DIRECTORY' },
  business: { label: '电商与零售', group: '业务观察', kicker: 'E-COMMERCE & RETAIL' },
  livecommerce: { label: '直播电商', group: '业务观察', kicker: 'LIVE COMMERCE' },
  overview: { label: '数据概览', group: '扩展' },
  yearly: { label: '年度总星榜', group: '扩展', kicker: 'STARS BY CREATION YEAR' },
  opportunity: { label: '商机研究', group: '扩展', kicker: 'RESEARCH SIGNALS' },
  activity: { label: '每日更新', group: '扩展', kicker: 'RECENT ACTIVITY' },
};
function syncViewControls() {
  const overview = S.view === 'overview';
  const directory = S.view === 'directory';
  const search = !overview && (!S.staticLite || directory);
  $('.search-box').hidden = !search;
  $('.overview-back').hidden = !overview;
  $('#translateButton').hidden = !directory;
  $('#categories').hidden = !search || S.view === 'business' || S.view === 'livecommerce';
}
function syncNavigation() {
  let hash = window.location?.hash?.slice(1);
  if (hash === 'trend' || hash === 'more') {
    hash = hash === 'more' ? 'yearly' : 'surging';
    window.history?.replaceState(null, '', '#' + hash);
  }
  const historyPanel = hash === 'summaryHistory' || hash === 'categoryHistory';
  const view = historyPanel ? 'overview' : Object.hasOwn(views, hash) ? hash : 'surging';
  if (S.view !== view) {
    for (const node of S.visibleSummaries.keys()) cancelSummary(node);
    S.view = view;
  }
  const { label, group, kicker } = views[view];
  for (const id of Object.keys(views)) $(`#${id}`).hidden = id !== view;
  $('#boardsView').hidden = view === 'overview';
  syncViewControls();
  if (kicker) {
    $('#boardKicker').textContent = kicker;
    $('#boardHeading').textContent = label;
  }
  $('#viewGroup').textContent = group;
  $('.breadcrumb strong').textContent = label;
  $('.skip-link').setAttribute('href', '#' + view);
  document.title = label + ' · GitHub Pulse';
  $$('.nav-item[data-view]').forEach((item) => {
    const active = item.dataset.view === view;
    item.classList.toggle('active', active);
    if (active) item.setAttribute('aria-current', 'page'); else item.removeAttribute('aria-current');
  });
  if (view === 'activity') void loadRecentActivity();
  if (!historyPanel) window.scrollTo?.({ top: 0, behavior: 'instant' });
}
window.addEventListener?.('hashchange', syncNavigation);
syncNavigation();
// 直接打开板块链接时，避免浏览器的默认锚点定位跳过页标题和筛选项。
window.addEventListener?.('load', () => window.requestAnimationFrame?.(() => {
  if (Object.hasOwn(views, window.location.hash.slice(1))) window.scrollTo({ top: 0, behavior: 'instant' });
}), { once: true });
if (window.matchMedia) {
  const mobile = window.matchMedia('(max-width: 700px)');
  const updateMetrics = () => { $('#metricsDisclosure').open = !mobile.matches; };
  updateMetrics();
  mobile.addEventListener('change', updateMetrics);
}
const isMac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || '');
if (!isMac) $('#searchKbd').textContent = 'Ctrl K';
document.addEventListener('keydown', (event) => { if (!$('.search-box').hidden && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); $('#searchInput').focus(); } });

/* ============================================================
 * 启动与对外 API
 * ============================================================ */
function renderPrecomputedSummary(data) {
  const m = data.metrics || {};
  $('#trackedCount').textContent = number(m.tracked);
  $('#newToday').textContent = m.newToday == null ? '—' : number(m.newToday);
  $('#activityCoverage').textContent = m.pushes + '/' + m.tracked + ' 个仓库有已核验的推送时间';
  $('#weeklyStars').textContent = m.weeklyStars == null ? '待获得' : delta(m.weeklyStars);
  $('#growthCoverage').textContent = '已发布 ' + number(m.weekKnown) + ' / ' + number(m.tracked) + ' 个工程' + (m.tracked ? ' · 覆盖 ' + (m.weekKnown / m.tracked * 100).toFixed(1) + '%' : '');
  $('#growthMetricLabel').textContent = '一周新增 Stars · 截至 ' + cutoffLabel(data.windowEnd);
  $('#mobileMetricSummary').textContent = compact(m.tracked) + ' 个工程 · 榜单覆盖 ' + (m.tracked ? (m.weekKnown / m.tracked * 100).toFixed(1) : '0') + '%';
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
  if (data.boards.yearly) renderYearly(data.boards.yearly);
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
    if (Date.parse(precomputed.generatedAt) !== Date.parse(directory.generatedAt)) return false;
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
    $('#dataStatus').textContent = '已加载精简数据（榜单和目录）。概览统计全部已核验工程。可在榜单页点击“刷新数据”获取最新样本。';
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
  $('#dataStatus').textContent = `精简目录按块加载（已加载 ${loaded}/${chunks} 块，共 ${number(index.total)} 个工程）。搜索与领域筛选只作用于目录。榜单、业务观察和概览统计全部已核验工程。可在榜单页点击“刷新数据”获取最新样本。`;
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
  syncViewControls();
  void loadRecentActivity();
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
    if (!precomputedIsFresh(index) || Date.parse(index.generatedAt) !== Date.parse(precomputed.generatedAt)) return false;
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
const SERVER_LITE_STATUS = '已加载服务端精简数据。采样概览统计已发布快照中的全部已核验工程，不受榜单页的搜索与筛选影响。今日增星进度按已保存的采集批次更新。';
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
// 首屏和目录是分别替换的文件，两个 API 也可能在替换前后各读一次目录。
// 老版榜单接口没有时间戳，首次加载和同一版本内的筛选仍兼容这种响应。
function matchesServerVersion(snapshot, directory, boards, requireBoardTime = false) {
  const time = Date.parse(snapshot?.generatedAt);
  return (!directory || Date.parse(directory.generatedAt) === time)
    && (!boards || (!requireBoardTime && boards.generatedAt === undefined) || Date.parse(boards.generatedAt) === time);
}
async function loadServerLite(precomputed, canRetry = true) {
  if (typeof fetch !== 'function' || !precomputed || !precomputedIsFresh(precomputed)) return false;
  const [directory, boards] = await Promise.all([fetchApiJson(directoryUrl(1)), fetchApiJson(boardsUrl())]);
  if (!usableDirectoryPage(directory) || !usableBoards(boards)) return false;
  if (!precomputedIsFresh({ generatedAt: directory.generatedAt, windowEnd: directory.windowEnd })) return false;
  if (!matchesServerVersion(precomputed, directory, boards)) {
    if (!canRetry) return false;
    const next = await fetchApiJson('./src/data/precomputed.json');
    return next?.schemaVersion === 1 && !!next.metrics && Date.parse(next.generatedAt) >= Date.parse(precomputed.generatedAt)
      && loadServerLite(next, false);
  }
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
  void loadRecentActivity();
  // 保留已展开的详情行，接口到达后重绘不丢失。
  $$('.repo-extra[open]').forEach(details => S.openRowDetails.add(details.dataset.key));
  renderPrecomputedSummary(S.precomputed);
  renderServerRankings();
  if (S.serverBoards.yearlyTop30) renderYearly(S.serverBoards.yearlyTop30);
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
async function loadServerView({ boards = false, page = S.browsePage, retry = false } = {}) {
  if (!S.serverLite) return false;
  const seq = ++S.serverSeq;
  const query = filterQuery();
  const current = Date.parse(S.precomputed.generatedAt);
  const publication = retry || S.serverPublishedAt > current;
  const [directoryResponse, boardsResponse, snapshot] = await Promise.all([
    fetchApiJson(directoryUrl(page)),
    boards || publication ? fetchApiJson(boardsUrl()) : null,
    publication ? fetchApiJson('./src/data/precomputed.json') : null,
  ]);
  const active = () => seq === S.serverSeq && S.serverLite && query === filterQuery();
  if (!active()) return false;
  const directory = usableDirectoryPage(directoryResponse) ? directoryResponse : null;
  const nextBoards = usableBoards(boardsResponse) ? boardsResponse : null;
  const complete = directory && nextBoards && snapshot?.schemaVersion === 1 && snapshot.metrics
    && precomputedIsFresh(snapshot) && Date.parse(snapshot.generatedAt) >= Math.max(current, S.serverPublishedAt);
  if ((publication && !complete) || !matchesServerVersion(publication ? snapshot : S.precomputed, directory, nextBoards, publication)) {
    // 一次短重试后交给下一次监控轮询。只有整组数据一致时才推进已展示的版本。
    if (!retry) setTimeout(() => {
      if (active()) void loadServerView({ page, retry: true });
    }, 1000);
    return false;
  }
  if (publication) {
    S.precomputed = snapshot;
    S.precomputedWindowEnd = snapshot.windowEnd || null;
  }
  if (!directory && !nextBoards) { $('#pageStatus').textContent = '服务端接口暂不可用，保留当前页。'; return false; }
  if (directory) { S.serverDirectory = directory; S.browsePage = directory.page; }
  if (nextBoards) S.serverBoards = nextBoards;
  if (boards || publication) renderServerLite();
  else renderServerDirectory();
  return true;
}
async function changeServerPage(direction) {
  const target = S.browsePage + direction;
  if (target < 1 || !await loadServerView({ page: target })) return;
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
// 进度轮询只更新监控区。新榜单发布时沿用当前筛选、页码和展开状态取回新版本。
window.addEventListener?.('pulse:published', event => {
  const publishedAt = Date.parse(event.detail);
  if (S.serverLite && !S.busy && publishedAt > Date.parse(S.precomputed?.generatedAt) && publishedAt >= S.serverPublishedAt) {
    S.serverPublishedAt = publishedAt;
    loadServerView({ boards: true });
  }
});
try {
  const precomputed = await applyPrecomputedFirst();
  S.liteMode = false;
  S.staticLite = false;
  // 有本地 API 时优先服务端精简模式；静态部署回退按块目录；再回退目录文件精简模式；最后才全量加载。
  if (!(await loadServerLite(precomputed)) && !(await loadStaticLite(precomputed)) && !(await loadLiteData())) {
    S.snapshot = await loadDashboardData(); S.precomputedWindowEnd = null; renderAll();
  }
} catch (error) { S.warning = `快照加载失败：${error.message}`; }
if (!S.liteMode && !S.serverLite && !S.staticLite) refresh({ silent: true });
setInterval(() => { if (!document.hidden) { if (S.serverLite) loadServerView({ boards: true }); else if (S.staticLite) reloadStaticLite(); else if (S.liteMode) loadLiteData(); else refresh({ silent: true }); } }, 30 * 60000);
setInterval(() => { if (S.snapshot && !S.busy) renderAll(); else checkActivityDay(); }, 60000);

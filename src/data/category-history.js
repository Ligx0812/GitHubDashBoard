const outcomes = { failed: '读取失败', missing: '缺少文档', unclear: '依据不足', classified: '成功' };
// 复核可能在读取 README 或调用模型时失败，明细中展示每个工程的具体原因。
const modelOutcomes = { ...outcomes, failed: '处理失败', unclear: '尚未确定' };
const labelsFor = run => run?.engine === 'deepseek' ? modelOutcomes : outcomes;
function renderEngine(node, run) {
  const model = run?.engine === 'deepseek';
  node.textContent = !run ? '' : model ? 'DeepSeek 复核' : '规则分类';
  node.setAttribute('data-engine', !run ? '' : model ? 'deepseek' : 'rules');
}
const number = n => n.toLocaleString('zh-CN');
const valid = n => Number.isSafeInteger(n) && n >= 0;
const local = time => new Date(time + 8 * 3600000).toISOString().slice(0, 19).replace('T', ' ');
function validRun(run) {
  return run && [run.planned, run.attempted, ...Object.keys(outcomes).map(k => run[k])].every(valid)
    && run.planned > 0 && run.attempted <= run.planned
    && Object.keys(outcomes).reduce((s, k) => s + run[k], 0) === run.attempted;
}

export function renderClassification(root, data, now, offline = false) {
  if (!root.querySelector('#categoryMonitor')) return;
  const item = id => root.querySelector('#category' + id);
  const text = (id, value) => {
    const el = item(id);
    if (el.textContent !== value) el.textContent = value;
  };
  const coverage = data?.coverage;
  const known = coverage && [coverage.total, coverage.covered, coverage.missing].every(valid)
    && coverage.covered + coverage.missing === coverage.total;
  const rate = known && coverage.total
    ? Math.min(coverage.missing ? 99.99 : 100, 100 * coverage.covered / coverage.total).toFixed(2) + '%' : '—';
  text('Rate', rate);
  text('Count', known ? number(coverage.covered) + ' / ' + number(coverage.total) : '');
  text('Missing', known ? number(coverage.missing) : '—');
  text('ReadmeCount', known && valid(coverage.byReadme) && coverage.byReadme <= coverage.covered
    ? 'README 已补齐 ' + number(coverage.byReadme) + ' 个' : known ? '按工程目录统计' : '暂无目录数据');
  const pending = known && valid(data.modelPending) && data.modelPending <= coverage.missing;
  item('ModelPending').hidden = !pending;
  text('ModelPending', pending ? '待 AI 复核 ' + number(data.modelPending) + ' 个' : '');
  text('Source', offline && known ? '上次记录' : '');
  const bar = item('Bar');
  bar.max = known && coverage.total || 1;
  bar.value = known ? coverage.covered : 0;
  bar.setAttribute('aria-valuetext', known ? '已分类 ' + coverage.covered + ' 个，共 ' + coverage.total + ' 个' : '暂无记录');

  const last = data?.lastBackfill;
  const at = Date.parse(last?.at);
  const recorded = validRun(last) && Number.isFinite(at);
  const active = !offline && validRun(data?.active) ? data.active : null;
  const batch = active || (recorded ? last : null);
  const stage = !active ? '已处理' : active.engine === 'deepseek' ? 'DeepSeek 复核中' : '规则补齐中';
  text('Progress', batch ? stage + ' ' + number(batch.attempted) + ' / ' + number(batch.planned) : '');
  const progress = item('BatchBar');
  progress.hidden = !active;
  progress.max = active?.planned || 1;
  progress.value = active?.attempted || 0;
  item('ActiveCounts').hidden = !active;
  const activeLabels = labelsFor(active);
  text('ActiveCounts', active ? '本轮' + ['classified', 'failed', 'missing', 'unclear']
    .map(key => activeLabels[key] + ' ' + number(active[key])).join(' · ') : '');
  const stamp = recorded ? local(at) : '';
  const date = stamp.slice(0, 10) === local(now).slice(0, 10) ? '今天' : stamp.slice(0, 10);
  text('RunTime', recorded ? date + ' ' + stamp.slice(11) : data?.historyAvailable === false ? '暂不可用' : '暂无记录');
  item('RunTime').title = recorded ? '北京时间 ' + stamp : '';
  renderEngine(item('RunEngine'), recorded ? last : null);
  const lastLabels = labelsFor(recorded ? last : null);
  text('FailedLabel', lastLabels.failed);
  text('UnclearLabel', lastLabels.unclear);
  text('RunState', !recorded ? '' : Date.parse(last.deferredUntil) > now ? '已暂停'
    : last.recovered ? '历史补录' : last.attempted < last.planned ? '部分完成' : '');
  for (const [id, key] of [['Classified', 'classified'], ['Failed', 'failed'], ['NoDocument', 'missing'], ['Unclear', 'unclear']]) {
    text(id, recorded ? number(last[key]) : '—');
    item(id).setAttribute('data-active', String(!!recorded && last[key] > 0));
  }
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function projectLine(item) {
  const li = element('li');
  const link = element('a', '', item.fullName);
  link.href = 'https://github.com/' + item.fullName;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  li.append(link, element('span', '', item.categoryLabel || item.reason));
  const retry = Date.parse(item.retryAt);
  if (Number.isFinite(retry)) {
    const time = element('time', '', '最早复查 ' + local(retry).slice(0, 16));
    time.dateTime = item.retryAt;
    li.append(time);
  }
  return li;
}

function buildDetails(run) {
  const labels = labelsFor(run);
  const body = element('div', 'history-body');
  const controls = element('div', 'category-results');
  const group = element('div');
  const search = element('input');
  search.type = 'search';
  search.placeholder = '搜索本组工程';
  search.setAttribute('aria-label', search.placeholder);
  const buttons = new Map();
  let selected;
  function show(key) {
    selected = key;
    for (const [status, button] of buttons) button.setAttribute('aria-pressed', String(status === key));
    group.className = 'history-group history-' + key;
    const query = search.value.trim().toLowerCase();
    const matches = run.items.filter(item => item.status === key && item.fullName.toLowerCase().includes(query));
    if (!matches.length) return group.replaceChildren(element('p', 'history-note', '本组没有匹配的工程'));
    const list = element('ul');
    list.setAttribute('aria-label', labels[key]);
    list.append(...matches.map(projectLine));
    group.replaceChildren(list);
  }
  for (const [key, label] of Object.entries(labels)) {
    if (!run[key]) continue;
    const button = element('button', '', label + ' ' + number(run[key]));
    button.type = 'button';
    button.dataset.result = key;
    button.addEventListener('click', () => { search.value = ''; show(key); });
    controls.append(button);
    buttons.set(key, button);
  }
  search.addEventListener('input', () => show(selected));
  controls.append(search);
  body.append(controls, group);
  if (run.recovered) body.append(element('p', 'history-note', '本次记录根据已保存的分类结果和读取状态补录，时间为最后一次分类检查时间。'));
  if (run.deferredUntil) body.append(element('p', 'history-note', '请求暂停，最早恢复时间为 ' + local(Date.parse(run.deferredUntil)) + '。'));
  show(buttons.keys().next().value);
  return body;
}

function historyRow(run) {
  const row = element('details', 'history-row');
  const header = element('summary');
  const time = element('time', '', local(Date.parse(run.at)));
  time.dateTime = run.at;
  const stamp = element('span', 'category-stamp');
  const engine = element('span', 'category-engine');
  renderEngine(engine, run);
  stamp.append(time, engine);
  const state = run.recovered ? '历史补录' : run.deferredUntil ? '暂停' : run.attempted < run.planned ? '部分完成' : '已完成';
  const counts = element('span', 'history-counts');
  for (const [key, label, style] of [['attempted', '已处理', 'added'], ['classified', '成功', 'generated'], ['failed', labelsFor(run).failed, 'failed']]) {
    const cell = element('span', run[key] ? 'history-' + style : '', label + ' ');
    cell.append(element('b', '', number(run[key])));
    counts.append(cell);
  }
  header.append(stamp, element('span', 'history-state', state), counts, element('span', 'history-chevron'));
  row.append(header);
  row.addEventListener('toggle', () => {
    if (row.open && row.childElementCount === 1) row.append(buildDetails(run));
  });
  return row;
}

export function createCategoryHistory(root, page, request) {
  const panel = root.querySelector('#categoryHistory');
  const toggle = root.querySelector('#categoryHistoryToggle');
  if (!panel || !toggle?.addEventListener) return;
  const list = panel.querySelector('#categoryHistoryList');
  const message = panel.querySelector('#categoryHistoryMessage');
  const records = new Map();
  let pending = false, latest;
  async function refresh(version) {
    if (pending || panel.hidden || page.hidden || panel.closest?.('#overview[hidden]')) return;
    if (version && latest === version) return;
    pending = true;
    if (!records.size) message.textContent = '正在读取分类补齐历史…';
    try {
      const data = await request('./api/category-history');
      if (!Array.isArray(data?.runs)) {
        latest = null;
        message.textContent = records.size ? '刷新失败，已保留上次记录' : '分类补齐历史暂不可用，稍后自动重试';
        return;
      }
      const runs = data.runs.filter(run => validRun(run) && run.attempted && Number.isFinite(Date.parse(run.at))
        && Array.isArray(run.items) && run.items.length === run.attempted);
      latest = runs[0]?.at;
      const keys = new Set(runs.map(run => run.at));
      for (const [at, row] of records) {
        if (!keys.has(at)) { row.remove(); records.delete(at); }
      }
      runs.forEach((run, i) => {
        if (records.has(run.at)) return;
        const row = historyRow(run);
        list.insertBefore(row, list.children[i] || null);
        records.set(run.at, row);
      });
      message.textContent = runs.length ? '' : '暂无分类补齐记录';
    } finally { pending = false; }
  }
  toggle.addEventListener('click', () => {
    panel.hidden = !panel.hidden;
    toggle.setAttribute('aria-expanded', String(!panel.hidden));
    if (!panel.hidden) void refresh();
  });
  function openFromLink() {
    if (page.defaultView?.location.hash !== '#categoryHistory') return;
    if (panel.hidden) toggle.click();
    root.querySelector('#categoryMonitor').scrollIntoView({ behavior: 'instant', block: 'start' });
  }
  if (root.isConnected) {
    page.defaultView?.addEventListener('hashchange', openFromLink);
    openFromLink();
  }
  return refresh;
}

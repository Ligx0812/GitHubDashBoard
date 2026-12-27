const statuses = { complete: '已完成', paused: '已暂停', 'quota-used': '额度用完', 'day-ended': '已跨日', superseded: '已换榜' };
const labels = { added: '新增入榜', generated: '生成成功', failed: '失败' };
const count = n => Number.isSafeInteger(n) && n >= 0 ? n.toLocaleString('zh-CN') : '—';

function element(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

function detailBlock(run, key) {
  const section = element('section', 'history-group history-' + key);
  section.append(element('h4', '', labels[key] + ' · ' + count(run[key])));
  const entries = run.details?.[key];
  if (!Array.isArray(entries) || entries.length !== run[key]) {
    section.append(element('p', '', '该轮未记录这项明细'));
    return section;
  }
  const list = element('ul');
  for (const entry of entries) {
    const name = key === 'failed' ? entry.fullName : entry;
    const li = element('li');
    const link = element('a', '', name);
    link.href = 'https://github.com/' + name;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    li.append(link);
    if (key === 'failed') li.append(element('span', '', entry.reason));
    list.append(li);
  }
  section.append(list);
  return section;
}

function historyRow(run) {
  const row = element('details', 'history-row');
  const header = element('summary');
  const stamp = new Date(Date.parse(run.at) + 8 * 3600000).toISOString().slice(0, 19).replace('T', ' ');
  const time = element('time', '', stamp);
  time.dateTime = run.at;
  const state = element('span', 'history-state', run.recovered ? '历史补录' : statuses[run.status]);
  header.append(time, state);
  const columns = element('span', 'history-counts');
  for (const [key, label] of Object.entries(labels)) {
    const cell = element('span', run[key] > 0 ? 'history-' + key : '', label + ' ');
    cell.append(element('b', '', count(run[key])));
    columns.append(cell);
  }
  header.append(columns, element('span', 'history-chevron'));
  row.append(header);
  // 长名单只在展开时创建，保留已展开行的滚动位置和键盘焦点。
  row.addEventListener('toggle', () => {
    if (!row.open || row.children.length !== 1) return;
    const body = element('div', 'history-body');
    if (run.recovered) body.append(element('p', 'history-note', '根据本机缓存和额度记录补录成功名单。时间为最后一次保存时间，新增和失败情况未记录。'));
    for (const key of Object.keys(labels)) {
      if (run[key] !== 0 && !(run.recovered && run[key] == null)) body.append(detailBlock(run, key));
    }
    if (!body.childElementCount) body.append(element('p', 'history-note', '本轮没有新增入榜、生成成功或失败的工程。'));
    row.append(body);
  });
  return row;
}

export function createSummaryHistory(root, page, request) {
  const panel = root.querySelector('#summaryHistory');
  const button = root.querySelector('#summaryHistoryToggle');
  if (!panel || !button?.addEventListener) return;
  const message = panel.querySelector('#summaryHistoryMessage');
  const filter = panel.querySelector('#summaryChangesOnly');
  const list = panel.querySelector('#summaryHistoryList');
  let pending, revision = 0;
  const records = new Map();
  function render(runs) {
    const keys = new Set(runs.map(run => run.at));
    for (const [key, record] of records) {
      if (!keys.has(key)) { record.row.remove(); records.delete(key); }
    }
    runs.forEach((run, index) => {
      let record = records.get(run.at);
      if (!record) {
        record = { row: historyRow(run) };
        records.set(run.at, record);
        list.insertBefore(record.row, list.children[index] || null);
      }
    });
    message.textContent = runs.length ? '' : filter.checked ? '暂无新增、成功或失败记录' : '暂无自动补齐记录';
  }
  async function refresh() {
    if (panel.hidden || page.hidden || pending || panel.closest?.('#overview[hidden]')) return;
    if (!records.size) message.textContent = '正在读取补齐历史…';
    const current = ++revision;
    pending = true;
    try {
      const data = await request('./api/summary-history' + (filter.checked ? '?changes=1' : ''));
      if (current !== revision) return;
      if (Array.isArray(data?.runs)) render(data.runs);
      else message.textContent = records.size ? '暂时无法刷新，已保留上次记录' : '补齐历史暂不可用，稍后将自动重试';
    } finally {
      if (current === revision) pending = false;
    }
  }
  button.addEventListener('click', () => {
    panel.hidden = !panel.hidden;
    button.setAttribute('aria-expanded', String(!panel.hidden));
    if (!panel.hidden) void refresh();
  });
  filter.addEventListener('change', () => {
    revision++;
    pending = false;
    render([]);
    void refresh();
  });
  function openFromLink() {
    if (page.defaultView?.location.hash !== '#summaryHistory') return;
    if (panel.hidden) button.click();
    root.querySelector('#summaryBreakdown').scrollIntoView({ behavior: 'instant', block: 'start' });
  }
  if (root.isConnected) {
    page.defaultView?.addEventListener('hashchange', openFromLink);
    openFromLink();
  }
  return refresh;
}

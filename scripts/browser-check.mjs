// 真实浏览器验收（零依赖）：启动本地静态服务与无头 Chrome，用 CDP 验证
// 1) 有本地 API 时进入服务端精简模式：只请求 precomputed.json + /api/*，不下载 directory.json/全量 JSON；
// 2) 限速下预计算首屏可见；3) 无本地 API 的静态部署进入 static-lite：只取目录索引 + 当前页块；
// 4) API 与目录文件均不可用时回退完整加载；5) 各导航页独立显示，支持手机、前进后退和直达链接。
// 默认自动选择空闲端口，并行任务不会互相占用；--port/--debug-port 仍可显式指定。
// 用法: node scripts/browser-check.mjs [--chrome <路径>] [--port 0] [--debug-port 0] [--out <目录>]
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PAGE_SIZE = 15;
const sleep = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
const USAGE = '用法: node scripts/browser-check.mjs [--chrome <路径>] [--port 0] [--debug-port 0] [--out <目录>]';
const CHROME_MISSING_MESSAGE = '找不到 Chrome/Chromium：用 --chrome 或 CHROME_PATH 指定（CI 的 ubuntu-latest 自带 /usr/bin/google-chrome）';

function parseArguments(argv) {
  const options = { port: null, debugPort: null, out: join(ROOT, '.scratch/browser-check'), chrome: null };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index + 1];
    if (argv[index] === '--help' || argv[index] === '-h') { options.help = true; continue; }
    if (argv[index] === '--chrome') { options.chrome = resolve(value); index += 1; }
    else if (argv[index] === '--port') { options.port = parsePort(value, '--port'); index += 1; }
    else if (argv[index] === '--debug-port') { options.debugPort = parsePort(value, '--debug-port'); index += 1; }
    else if (argv[index] === '--out') { options.out = resolve(value); index += 1; }
    else throw new Error(`未知参数: ${argv[index]}`);
  }
  return options;
}

function parsePort(value, name) {
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error(`${name} 需要 0–65535 的整数，收到: ${value}`);
  return port;
}

async function freePort() {
  const server = createServer();
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const { port } = server.address();
  await new Promise((resolveClose) => server.close(resolveClose));
  return port;
}

function findChrome(explicit) {
  const candidates = [
    explicit,
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate)) || null;
}

function chromeArguments(debugPort, profile) {
  const args = ['--headless=new', `--remote-debugging-port=${debugPort}`, '--remote-allow-origins=*',
    `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions'];
  // GitHub Actions 等容器/受限环境常禁用非特权用户命名空间，无头验收不需要沙箱。
  if (process.env.CI) args.push('--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu');
  return [...args, 'about:blank'];
}

async function waitForHttp(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { const response = await fetch(url); if (response.ok) return true; } catch { /* 还没起来 */ }
    await sleep(150);
  }
  return false;
}

// 目录 API 的可用工程数决定页面实际能渲染多少行：真实数据集取满第一页（15 行），
// CI fixture 只有 8 个工程时按 8 行验收，避免把固定 15 行写死。
async function expectedDirectoryRows(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/directory?page=1&pageSize=1`);
    if (!response.ok) return PAGE_SIZE;
    const data = await response.json();
    return Number.isSafeInteger(data.total) && data.total > 0 ? Math.min(PAGE_SIZE, data.total) : PAGE_SIZE;
  } catch {
    return PAGE_SIZE;
  }
}

// 静态分块模式的行数由目录索引的 total 决定；索引不存在（本地还没重建预计算）时跳过该场景。
async function expectedStaticDirectoryRows(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/src/data/directory/index.json`);
    if (!response.ok) return null;
    const index = await response.json();
    if (!Number.isSafeInteger(index.total) || index.total < 1) return null;
    return Math.min(PAGE_SIZE, index.total);
  } catch {
    return null;
  }
}

async function connectCdp(debugPort) {
  const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
  const page = targets.find((target) => target.type === 'page');
  if (!page) throw new Error('没有可用的页面目标');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let sequence = 0;
  const pending = new Map();
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (!message.id) return;
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    message.error ? waiter.reject(new Error(message.error.message)) : waiter.resolve(message.result);
  };
  await new Promise((resolveOpen, rejectOpen) => { ws.onopen = resolveOpen; ws.onerror = rejectOpen; });
  const send = (method, params = {}) => new Promise((resolveSend, rejectSend) => {
    const id = ++sequence;
    pending.set(id, { resolve: resolveSend, reject: rejectSend });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result.value;
  return { ws, send, evaluate };
}

const STATE = `(() => {
  const rows = selector => document.querySelectorAll(selector + ' .repo-row').length;
  const resources = performance.getEntriesByType('resource').map(entry => {
    const url = new URL(entry.name);
    return { name: url.pathname.split('/').pop(), path: url.pathname, start: Math.round(entry.startTime) };
  });
  const status = document.querySelector('#dataStatus')?.textContent || '';
  return {
    tracked: document.querySelector('#trackedCount')?.textContent || '',
    mode: window.githubPulse?.getMode?.() || '',
    collection: document.querySelector('#collectionMonitor')?.dataset.state || '',
    collectionPending: document.querySelector('#collectionPending')?.textContent || '',
    metadataPending: document.querySelector('#metadataPending')?.textContent || '',
    summaryRemaining: document.querySelector('#summaryRemaining')?.textContent || '',
    summaryMissing: document.querySelector('#summaryMissing')?.textContent || '',
    precomputed: status.includes('预计算首屏'),
    surgeRows: rows('#surgeBoardTable'),
    newRows: rows('#newBoardTable'),
    directoryRows: rows('#repositoryTable'),
    businessRows: rows('#businessTable'),
    resources: resources.filter(entry => /precomputed|github-snapshot|star-history\\.json|star-activity\\.json|directory\\.json|directory\\/index\\.json|directory\\/chunk-\\d+\\.json|^\\/api\\//.test(entry.path)),
  };
})()`;

// 预计算首屏在接口返回后很快会被服务端精简模式替换，轮询 250ms 可能错过这个瞬间。
// 注入 MutationObserver 在页面脚本运行前记录“预计算首屏已渲染”的唯一证据。
const PREPAINT_SCRIPT = `(() => {
  window.__pulseFirstPaint = null;
  const scan = () => {
    if (window.__pulseFirstPaint) return true;
    const status = document.querySelector('#dataStatus')?.textContent || '';
    const surgeRows = document.querySelectorAll('#surgeBoardTable .repo-row').length;
    if (!status.includes('预计算首屏') || surgeRows === 0) return false;
    const resources = performance.getEntriesByType('resource').map((entry) => {
      const url = new URL(entry.name);
      return { name: url.pathname.split('/').pop(), path: url.pathname, start: Math.round(entry.startTime) };
    }).filter((entry) => /precomputed|github-snapshot|directory\\.json|^\\/api\\//.test(entry.path));
    window.__pulseFirstPaint = {
      at: Math.round(performance.now()),
      tracked: document.querySelector('#trackedCount')?.textContent || '',
      precomputed: true,
      surgeRows,
      resources,
    };
    return true;
  };
  let observer = null;
  const start = () => {
    if (scan()) return;
    observer = new MutationObserver(() => { if (scan()) observer.disconnect(); });
    observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();`;

async function waitForValue(read, timeoutMs, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await sleep(intervalMs);
  }
  return null;
}

function writeReport(out, report) {
  writeFileSync(join(out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) { console.log(USAGE); return; }
  mkdirSync(options.out, { recursive: true });
  const chromePath = findChrome(options.chrome);
  if (!chromePath) {
    const report = { ok: false, stage: 'chrome', error: CHROME_MISSING_MESSAGE, out: options.out };
    writeReport(options.out, report);
    console.error(JSON.stringify(report, null, 2));
    process.exitCode = 2;
    return;
  }
  const port = Number.isSafeInteger(options.port) && options.port > 0 ? options.port : await freePort();
  const debugPort = Number.isSafeInteger(options.debugPort) && options.debugPort > 0 ? options.debugPort : await freePort();
  const profile = mkdtempSync(join(tmpdir(), 'pulse-browser-'));
  let server = null;
  let chrome = null;
  let cdp = null;
  let fatal = null;
  const failures = [];
  const report = { chrome: chromePath, port, debugPort };
  const check = (label, ok, detail) => { if (!ok) failures.push({ label, detail }); };
  let minDirectoryRows = PAGE_SIZE;
  let minStaticRows = null;

  try {
    server = spawn(process.execPath, ['scripts/serve.mjs'], {
      cwd: ROOT, env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', GITHUB_PULSE_AUTOSYNC: '0', GITHUB_PULSE_SUMMARIES: '0',
        GITHUB_PULSE_DASHBOARD_QUOTA: '0' }, stdio: 'ignore',
    });
    if (!(await waitForHttp(`http://127.0.0.1:${port}/`, 8000))) throw new Error('本地服务未启动');
    minDirectoryRows = await expectedDirectoryRows(port);
    report.expectedDirectoryRows = minDirectoryRows;
    minStaticRows = await expectedStaticDirectoryRows(port);
    report.expectedStaticDirectoryRows = minStaticRows;
    chrome = spawn(chromePath, chromeArguments(debugPort, profile), { stdio: 'ignore' });
    let connected = false;
    for (let attempt = 0; attempt < 40 && !connected; attempt += 1) {
      try { cdp = await connectCdp(debugPort); connected = true; } catch { await sleep(250); }
    }
    if (!connected) throw new Error('Chrome CDP 未就绪');
    const { send, evaluate, ws } = cdp;
    await send('Page.enable');
    await send('Network.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });

    const navigate = async (url) => { await send('Page.navigate', { url }); };
    const waitFor = async (predicate, timeoutMs, label, intervalMs = 250) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const state = await evaluate(STATE);
        if (predicate(state)) return state;
        await sleep(intervalMs);
      }
      throw new Error(`等待超时: ${label}`);
    };
    const shoot = async (name) => {
      const shot = await send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(join(options.out, name), Buffer.from(shot.data, 'base64'));
    };
    // 隐藏的视图继续接收采集状态。除了读取 DOM 数据，还要检查真正显示的内容和当前导航。
    let previousView;
    const checkView = async (hash, label, expectedDate) => {
      const overview = ['#overview', '#summaryHistory', '#categoryHistory'].includes(hash);
      const current = overview ? 'overview' : hash.slice(1) || 'surging';
      let state;
      const ready = await waitForValue(async () => {
        state = await evaluate(`(() => {
          const visible = selector => !!document.querySelector(selector)?.checkVisibility({ checkVisibilityCSS: true });
          // 验证实际工程行或空状态，避免只有空表容器时误判。
          const pages = {
            surging: ['#surging', '#surgeBoardTable > :first-child'],
            rankings: ['#rankings', '#newBoardTable > :first-child'],
            directory: ['#directory', '#repositoryTable > :first-child'],
            business: ['#business', '#businessTable > :first-child'],
            livecommerce: ['#livecommerce', '#liveTable > :first-child'],
            yearly: ['#yearly', '#yearlyTabs [data-year]', '#yearlyBoard .yearly-group[data-year]'],
            opportunity: ['#opportunity', '#opportunityTable > :first-child'],
            activity: ['#activity', '#activityTabs [data-date]', '#activityList', '#activityList .activity-item .repo-link, #activityList .empty-state'],
            overview: ['#overview', '#overviewHeading', '.overview-back', '.provenance-bar', '#metricsDisclosure',
              '#collectionMonitor', '#metadataMonitor', '#summaryMonitor', '#summaryBreakdown', '#categoryMonitor'],
          };
          if (!matchMedia('(max-width: 700px)').matches) pages.overview.push('#sourceLabel', '#trackedCount');
          const wrongVisibility = Object.entries(pages).flatMap(([view, selectors]) =>
            selectors.filter(selector => visible(selector) !== (view === '${current}')));
          if (visible('#boardsView') === ${overview}) wrongVisibility.push('#boardsView');
          if (visible('#translateButton') !== ('${current}' === 'directory')) wrongVisibility.push('#translateButton');
          const filters = ['surging', 'rankings', 'directory', 'yearly', 'opportunity', 'activity'].includes('${current}');
          if (visible('#categories') !== filters || visible('#categoryTabs button') !== filters) wrongVisibility.push('#categories');
          if (visible('#searchInput') === ${overview}) wrongVisibility.push('#searchInput');
          const button = document.querySelector('#activityExpand');
          const activityDate = document.querySelector('#activityTabs .category-tab.active')?.dataset.date;
          if ('${current}' === 'activity') {
            const message = document.querySelector('#activityList .empty-state')?.textContent;
            if (!button || button.disabled || (!button.hidden && !visible('#activityExpand'))
                || (message && (!button.hidden || /无法|不可用|失败|重试/.test(message)))) {
              wrongVisibility.push('#activityExpand / ' + message);
            }
            const tabs = [...document.querySelectorAll('#activityTabs [data-date]')];
            if (!activityDate || !tabs.every(tab => {
              const selected = tab.dataset.date === activityDate;
              return tab.matches('button.category-tab') && tab.classList.contains('active') === selected
                && tab.getAttribute('aria-pressed') === String(selected);
            })) wrongVisibility.push('#activityTabs');
            const rows = [...document.querySelectorAll('#activityList .activity-item')];
            if (!rows.length && !message) wrongVisibility.push('没有工程也没有空状态');
            if (rows.length && (message || !rows.every(row => {
              const timestamp = Date.parse(row.dataset.pushedAt);
              return Number.isFinite(timestamp) && new Date(timestamp + 8 * 3600000).toISOString().slice(0, 10) === activityDate
                && row.querySelector('.repo-link')?.checkVisibility();
            }))) wrongVisibility.push('推送时间与所选北京日期不符');
            for (const el of [document.querySelector('#activity'), document.querySelector('#activityTabs'),
              document.querySelector('#activityList'), ...tabs, ...rows]) {
              const rect = el.getBoundingClientRect();
              if (!el.checkVisibility() || rect.left < 0 || rect.right > innerWidth || el.scrollWidth > el.clientWidth + 1) {
                wrongVisibility.push('横向溢出或不可见 ' + (el.id || el.dataset.date || el.className));
              }
            }
          } else if (visible('#activityExpand')) wrongVisibility.push('#activityExpand');
          const selected = selector => [...document.querySelectorAll('a[data-view]' + selector)].map(a => a.dataset.view).join(',');
          return {
            hash: location.hash,
            timeOrigin: performance.timeOrigin,
            activityDate,
            activityRows: document.querySelectorAll('#activityList .activity-item').length,
            canExpand: visible('#activityExpand'),
            recentDates: performance.getEntriesByType('resource').map(entry => new URL(entry.name))
              .filter(url => url.pathname === '/api/directory' && url.searchParams.get('sort') === 'recent')
              .map(url => url.searchParams.get('date')),
            active: selected('.active'),
            current: selected('[aria-current]'),
            heading: document.querySelector('${overview ? "#overviewHeading" : "#boardHeading"}')?.textContent.trim(),
            breadcrumb: document.querySelector('.breadcrumb strong')?.textContent.trim(),
            wrongVisibility,
            history: visible('#summaryHistory'),
            categoryHistory: visible('#categoryHistory'),
          };
        })()`);
        return state?.hash === hash && state.active === current && state.current === current && !state.wrongVisibility.length
          && state.history === (hash === '#summaryHistory')
          && state.categoryHistory === (hash === '#categoryHistory')
          && (!expectedDate || state.activityDate === expectedDate)
          && state.heading && state.breadcrumb === state.heading;
      }, current === 'activity' ? 10000 : 3000);
      check(label, ready, state);
      if (!ready) return;
      // 同一文档中切回每日更新允许复用缓存，其他视图不能额外请求最近推送。
      const prior = previousView?.timeOrigin === state.timeOrigin ? previousView.recentDates.length : 0;
      const requests = state.recentDates.slice(prior);
      check(label + '，按需读取所选日期的推送', current === 'activity'
        ? state.recentDates.includes(state.activityDate) && requests.every(date => date === state.activityDate)
        : state.recentDates.length === prior, state);
      previousView = state;
      return state;
    };
    const clickView = async (view, label) => {
      const clicked = await evaluate(`(() => {
        const link = document.querySelector('a[data-view="${view}"]');
        if (!link) return false;
        link.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        const rect = link.getBoundingClientRect();
        if (!link.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))) return false;
        link.click();
        return true;
      })()`);
      check('可点击导航 ' + view, clicked);
      await checkView('#' + view, label);
    };
    const shootView = async (name) => {
      await evaluate(`Promise.all([...document.querySelectorAll('.nav-item')].flatMap(a => a.getAnimations().map(t => t.finished))).then(() => true)`);
      await shoot(name);
    };
    const checkDailyProgress = async layout => {
      check(layout + '增星历史与全目录基础信息分别显示进度和待更新数，缺少记录保留空值', await evaluate(`(() => {
        const cards = [...document.querySelectorAll('#collectionMonitor > .daily-progress')];
        if (cards.length !== 2 || !cards.every(el => el.checkVisibility() && el.scrollWidth <= el.clientWidth + 1)) return false;
        const read = key => document.querySelector('#metadata' + key).textContent.replaceAll(',', '');
        const pending = read('Pending'), rate = read('Percent'), count = read('Count');
        if (pending === '—') return rate === '—' && !count && read('Detail').includes('暂无');
        const [done, total] = count.split(' / ').map(Number);
        return done + Number(pending) === total && (total === 0 ? rate === '—'
          : Math.abs(parseFloat(rate) - done * 100 / total) <= 0.11 && (pending === '0') === (rate === '100.0%'));
      })()`));
    };
    const checkCategory = async mobile => {
      const layout = mobile ? '手机' : '桌面';
      if (!mobile) {
        const before = await evaluate(STATE);
        check('分类历史在首次展开前不请求工程名单', !before.resources.some(entry => entry.path === '/api/category-history'), before.resources);
      }
      check(layout + '按需摘要、自动摘要与分类复核共享每日 100 次，标明中文摘要优先', await evaluate(`(() => {
        const root = document.querySelector('#summaryMonitor');
        const usage = ['Remaining', 'OnDemand', 'Backfill', 'Classification'].map(key => root.querySelector('#summary' + key));
        const unknown = root.querySelector('#summaryDetail').textContent.match(/另有 ([0-9]+) 个来源未记录/);
        return root.textContent.includes('共享额度') && root.textContent.includes('中文摘要优先')
          && root.querySelector('#summaryBar').max === 100
          && usage.every(el => el?.checkVisibility() && /^[0-9]+$/.test(el.textContent))
          && usage.reduce((sum, el) => sum + Number(el.textContent), Number(unknown?.[1] || 0)) === 100;
      })()`));
      check(layout + '展示分类覆盖率、未分类与待 AI 复核数，历史默认收起', await evaluate(`(() => {
        const root = document.querySelector('#categoryMonitor');
        const rate = root.querySelector('#categoryRate').textContent;
        const bar = root.querySelector('#categoryBar');
        const visible = ['Rate', 'Count', 'Missing', 'ModelPending'].every(key => {
          const el = root.querySelector('#category' + key);
          return el?.checkVisibility() && /[0-9]/.test(el.textContent);
        });
        return visible && bar.checkVisibility() && rate.includes('%') && Math.abs(parseFloat(rate) - bar.position * 100) <= 0.51
          && root.querySelector('#categoryHistory').hidden
          && root.querySelector('#categoryHistoryToggle').getAttribute('aria-expanded') === 'false';
      })()`));
      await evaluate(`document.querySelector('#categoryHistoryToggle')?.click()`);
      const ready = await waitForValue(() => evaluate(`(() => {
        if (!document.querySelector('#categoryHistory')?.checkVisibility()
            || document.querySelector('#categoryHistoryToggle').getAttribute('aria-expanded') !== 'true'
            || !performance.getEntriesByType('resource').some(entry => new URL(entry.name).pathname === '/api/category-history')) return;
        const row = document.querySelector('#categoryHistoryList .history-row');
        if (!row) return /暂无/.test(document.querySelector('#categoryHistoryMessage')?.textContent) && 'empty';
        if (!row.open) row.querySelector('summary')?.click();
        return row.open && row.querySelector('li a')?.checkVisibility() && 'details';
      })()`), 5000);
      check(layout + '按需请求分类历史并展开首轮工程明细，兼容无记录', ready);
      if (ready === 'details') {
        check(layout + '显示最近补齐时间、分类成功数与失败数，明细链接指向对应仓库', await evaluate(`(() => {
          const row = document.querySelector('#categoryHistoryList .history-row[open]');
          const engine = row.querySelector('.category-engine');
          if (!engine?.checkVisibility() || !['规则分类', 'DeepSeek 复核'].includes(engine.textContent)) return false;
          const failure = engine.dataset.engine === 'deepseek' ? '处理失败' : '读取失败';
          const counts = ['RunTime', 'Classified', 'Failed', 'NoDocument', 'Unclear'].every(key => {
            const el = document.querySelector('#category' + key);
            return el?.checkVisibility() && /[0-9]/.test(el.textContent);
          });
          return counts && row.querySelector('summary').textContent.includes(failure)
            && document.querySelector('#categoryRunEngine').checkVisibility()
            && [...row.querySelectorAll('li a')].every(link => link.href === 'https://github.com/' + link.textContent.trim());
        })()`));
      }
      const overflow = await evaluate(`(() => {
        const root = document.querySelector('#categoryMonitor');
        const items = [root, ...root.querySelectorAll('.collection-item, .category-outcomes, #categoryHistory, #categoryHistoryToggle, .history-row, summary, [data-result], ul, li')];
        return items.filter(el => {
          const rect = el.getBoundingClientRect();
          return el.checkVisibility() && (rect.left < -1 || rect.right > innerWidth + 1 || el.scrollWidth > el.clientWidth + 1);
        }).map(el => el.id || el.className || el.tagName);
      })()`);
      check(layout + '分类覆盖及展开的补齐历史无横向溢出', overflow?.length === 0, overflow);
      await evaluate(`window.scrollBy({top: document.querySelector('#categoryMonitor').getBoundingClientRect().top
        - document.querySelector('.topbar').getBoundingClientRect().bottom - 12, behavior: 'instant'})`);
      await shoot(mobile ? 'category-mobile.png' : 'category-desktop.png');
      check(layout + '分类历史可以单独收起', await evaluate(`(() => {
        document.querySelector('#categoryHistoryList .history-row[open] > summary')?.click();
        document.querySelector('#categoryHistoryToggle').click();
        return document.querySelector('#categoryHistory').hidden && document.querySelector('#summaryHistory').hidden;
      })()`));
    };
    const checkYearly = async (mobile) => {
      const layout = mobile ? '手机' : '桌面';
      const current = new Date().getUTCFullYear();
      const years = await evaluate(`[...document.querySelectorAll('#yearlyTabs [data-year]')].map(tab => Number(tab.dataset.year))`);
      const other = years.find(year => Number.isInteger(year) && year !== current);
      check(layout + '年度榜提供当年和其他年份', years.includes(current) && other && new Set(years).size === years.length, years);
      if (!other) return;
      check(layout + '年份按钮无需横向滚动即可全部看到', await evaluate(`(() => {
        const tabs = document.querySelector('#yearlyTabs');
        return tabs.scrollWidth <= tabs.clientWidth + 1 && [...tabs.querySelectorAll('[data-year]')].every(tab => {
          const rect = tab.getBoundingClientRect();
          return tab.checkVisibility() && rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth
            && rect.top >= 0 && rect.bottom <= innerHeight && tab.scrollWidth <= tab.clientWidth + 1;
        });
      })()`));
      const expectYear = async (year, label) => {
        const ready = await waitForValue(() => evaluate(`(() => {
          const tabs = [...document.querySelectorAll('#yearlyTabs [data-year]')];
          const board = document.querySelector('#yearlyBoard');
          const groups = board.querySelectorAll('.yearly-group');
          const group = groups[0];
          if (groups.length !== 1 || group.matches('details') || Number(group.dataset.year) !== ${year}) return false;
          if (tabs.filter(tab => Number(tab.dataset.year) === ${year}).length !== 1 || !tabs.every(tab => {
            const selected = Number(tab.dataset.year) === ${year};
            return tab.matches('button.category-tab') && tab.classList.contains('active') === selected
              && tab.getAttribute('aria-pressed') === String(selected);
          })) return false;
          const rows = [...board.querySelectorAll('.repo-row')];
          if (!rows.length) return group.querySelector('.empty-state')?.checkVisibility();
          return !board.querySelector('.empty-state') && rows.every(row => {
            const createdAt = row.querySelector('.repo-summary')?.dataset.version?.split('|')[1];
            return group.contains(row) && row.querySelector('.repo-link')?.checkVisibility()
              && new Date(createdAt).getUTCFullYear() === ${year};
          });
        })()`), 3000);
        check(layout + label, ready, { year, years });
      };
      await expectYear(current, '年度榜默认只展示当前 UTC 年');
      await shootView(mobile ? 'yearly-mobile.png' : 'yearly.png');
      await evaluate(`document.querySelector('#yearlyTabs [data-year="${other}"]')?.click()`);
      await expectYear(other, '切换后仅展示所选年份的工程或空状态');
      await clickView('opportunity', layout + '从年度榜切换到商机研究');
      await clickView('yearly', layout + '从商机研究返回年度榜');
      await expectYear(other, '返回年度榜保留所选年份');
    };
    const checkActivity = async mobile => {
      const layout = mobile ? '手机' : '桌面';
      const now = Date.now() + 8 * 3600000;
      const dates = Array.from({ length: 7 }, (_, index) => new Date(now - index * 86400000).toISOString().slice(0, 10));
      const buttons = await evaluate(`[...document.querySelectorAll('#activityTabs [data-date]')].map(tab => tab.dataset.date)`);
      const complete = buttons.length === 7 && dates.every(date => buttons.includes(date));
      check(layout + '可选择北京时间今天及前六个自然日', complete, buttons);
      if (!complete) return;
      let expanded = false;
      for (const date of dates) {
        const today = date === dates[0];
        if (!today) await evaluate(`document.querySelector('#activityTabs [data-date="${date}"]')?.click()`);
        // 每次切换完成后同步请求计数，离开每日更新时才能识别多余的请求。
        const state = await checkView('#activity', layout + (today ? '每日更新默认今天 ' : '仅显示推送日期 ') + date, date);
        if (!state) return;
        if (today) await shootView(mobile ? 'activity-mobile.png' : 'activity.png');
        if (state.canExpand && !expanded) {
          await evaluate("document.querySelector('#activityExpand').click()");
          const more = await checkView('#activity', layout + '展开后推送仍属于 ' + date, date);
          check(layout + '展开每日更新后工程增加', more?.activityRows > state.activityRows, more);
          expanded = true;
        }
      }
      await clickView('surging', layout + '从每日更新返回飙升榜');
      await clickView('activity', layout + '再次进入每日更新');
      await checkView('#activity', layout + '切回后保留所选的北京日期', dates.at(-1));
    };
    const checkDirectoryCategories = async layout => {
      for (const id of ['gaming', 'systems', 'media', 'finance', 'uncategorized', 'all']) {
        const tab = await evaluate(`(() => {
          const button = document.querySelector('#categoryTabs [data-category="${id}"]');
          if (!button) return null;
          button.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'instant' });
          const rect = button.getBoundingClientRect();
          if (!button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))) return null;
          const label = button.firstChild.textContent.trim();
          const count = button.querySelector('span').textContent;
          button.click();
          return { label, count };
        })()`);
        const matched = tab && await waitForValue(() => evaluate(`(() => {
          const { label, count } = ${JSON.stringify(tab)};
          if (!document.querySelector('#categoryTabs [data-category="${id}"][aria-pressed="true"]')) return false;
          if (count === '0') return !!document.querySelector('#repositoryTable .empty-state');
          const rows = [...document.querySelectorAll('#repositoryTable .repo-row')];
          return document.querySelector('#browseCount').textContent.includes('/ ' + count + ' 个')
            && rows.length > 0 && ('${id}' === 'all' || rows.every(row => row.querySelector('.category-chip')?.textContent === label));
        })()`), 5000);
        check(layout + '目录分类可点击，工程标签与总数匹配 ' + id, matched, tab);
      }
    };
    const checkBoards = async (mobile) => {
      const layout = mobile ? '手机' : '桌面';
      for (const view of ['rankings', 'directory', 'business', 'livecommerce', 'yearly', 'opportunity', 'activity', 'surging']) {
        await clickView(view, layout + '导航仅显示并选中 ' + view);
        if (view === 'directory') {
          await shootView(mobile ? 'directory-mobile.png' : 'directory.png');
          await checkDirectoryCategories(layout);
        }
        if (!mobile && view === 'activity') await checkActivity(false);
        if (!mobile && view === 'yearly') await checkYearly(false);
        if (!mobile && view === 'opportunity') await shootView('opportunity.png');
      }
      await evaluate('history.back()');
      await checkView('#activity', layout + '后退恢复每日更新');
      await evaluate('history.forward()');
      await checkView('#surging', layout + '前进恢复飙升榜');
    };

    // 1) 正常网络：服务端精简模式，只走 API，不请求 directory.json 与全量 JSON
    await navigate(`http://127.0.0.1:${port}/`);
    report.final = await waitFor((state) => state.mode === 'server-lite' && state.directoryRows >= minDirectoryRows && state.surgeRows > 0
      && state.collection && state.collection !== 'loading', 30000, '服务端精简数据及采集状态');
    await shoot('final.png');
    await checkView('', '首页只显示飙升榜');
    check('扩展区有四个独立页面', await evaluate(`[...document.querySelectorAll('nav[aria-label="扩展"] a[data-view]')]
      .map(a => a.dataset.view).join(',') === 'overview,yearly,opportunity,activity'`));
    check('已移除更多视角入口及合并面板', await evaluate(`!document.querySelector('a[data-view="more"], a[href="#more"], #morePanel, #more')`));
    report.order = report.final.resources;
    const apiPaths = new Set(report.final.resources.map((entry) => entry.path));
    check('正常加载不请求 45 MB 全量 JSON', !report.final.resources.some((entry) => entry.name === 'github-snapshot.json'), report.order);
    check('正常加载不请求 16.7 MB directory.json', !report.final.resources.some((entry) => entry.name === 'directory.json'), report.order);
    check('服务端精简模式请求目录与榜单接口', apiPaths.has('/api/directory') && apiPaths.has('/api/boards'), report.order);
    check('采集状态使用独立接口', apiPaths.has('/api/collection-status') && /[0-9]/.test(report.final.collectionPending), report.final);
    check('摘要进度与采集状态一起加载', /[0-9]/.test(report.final.summaryRemaining) && /[0-9]/.test(report.final.summaryMissing), report.final);
    check('服务端目录、榜单与业务数据已加载', report.final.directoryRows >= minDirectoryRows && report.final.surgeRows > 0 && report.final.businessRows > 0 && report.final.tracked !== '', report.final);
    const initialTime = await evaluate('performance.timeOrigin');
    await clickView('overview', '数据概览独立显示，标题和导航一致，榜单隐藏');
    await checkDailyProgress('桌面');
    await shootView('overview.png');
    const statusRequests = async () => (await evaluate(STATE)).resources.filter(r => r.path === '/api/collection-status').length;
    await waitForValue(() => evaluate(`document.querySelector('#overviewRefresh')?.disabled === false`), 4000);
    const beforeRefresh = await statusRequests();
    await evaluate(`document.querySelector('#overviewRefresh')?.click()`);
    check('概览可以手动刷新状态', await waitForValue(async () => (await statusRequests()) > beforeRefresh, 4000));
    check('四个板块分别显示摘要覆盖并列出最近补齐结果', await evaluate(`(() => {
      const groups = [...document.querySelectorAll('#summaryBreakdown .summary-group')];
      return groups.length === 4 && groups.every(group => group.querySelector('progress')
        && /已有|暂无工程/.test(group.textContent)) && document.querySelectorAll('#summaryRun b').length === 3;
    })()`));
    await checkCategory(false);
    await evaluate(`document.querySelector('.overview-back').click()`);
    await checkView('#surging', '从数据概览返回飙升榜后隐藏监控和摘要');
    await checkBoards(false);
    for (const [width, height] of [[1366, 768], [320, 640], [375, 812]]) {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 960 });
      check(width + 'px 宽度可同时看到四个扩展入口', await evaluate(`(() => {
        const group = document.querySelector('nav[aria-label="扩展"]');
        return group.scrollWidth <= group.clientWidth + 1 && [...group.querySelectorAll('a')].every(link => {
          const rect = link.getBoundingClientRect();
          return rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight;
        });
      })()`));
    }
    await sleep(150);
    await checkBoards(true);
    await clickView('overview', '手机可从榜单导航进入独立的数据概览');
    await checkDailyProgress('手机');
    check('手机上无需展开采样统计即可查看全部采集和摘要指标', await evaluate(`(() => {
      const items = [...document.querySelectorAll('#collectionMonitor > .collection-item, #summaryMonitor .collection-item, #summaryBreakdown .summary-group, #summaryRun, #summaryBreakdown, .summary-total')];
      return !document.querySelector('#metricsDisclosure').open && items.length === 15 && items.every(el => {
        const rect = el.getBoundingClientRect();
        return rect.height > 0 && rect.left >= 0 && rect.right <= innerWidth && el.scrollWidth <= el.clientWidth + 1;
      });
    })()`));
    check('手机上可单独展开采样统计并再次收起', await evaluate(`(() => {
      const toggle = document.querySelector('#metricsDisclosure > summary');
      toggle.click();
      const count = document.querySelector('#trackedCount');
      const shown = count.checkVisibility() && /[0-9]/.test(count.textContent);
      toggle.click();
      return shown && !document.querySelector('#metricsDisclosure').open;
    })()`));
    await evaluate(`window.scrollBy({top: document.querySelector('#collectionMonitor').getBoundingClientRect().top
      - document.querySelector('.topbar').getBoundingClientRect().bottom - 12, behavior: 'instant'})`);
    await shoot('collection-mobile.png');
    await checkCategory(true);
    const unopened = await evaluate(STATE);
    check('进入概览但未展开补齐历史时不加载工程名单', !unopened.resources.some(entry => entry.path === '/api/summary-history'), unopened.resources);
    await evaluate(`document.querySelector('#summaryHistoryToggle').click()`);
    const historyReady = await waitForValue(() => evaluate(`!document.querySelector('#summaryHistory').hidden &&
      (!!document.querySelector('#summaryHistoryList .history-row') || document.querySelector('#summaryHistoryMessage').textContent === '暂无自动补齐记录')`), 5000);
    check('补齐历史按需加载，兼容空记录', historyReady);
    if (historyReady) {
      await evaluate(`document.querySelector('#summaryChangesOnly').click()`);
      const filtered = await waitForValue(() => evaluate(`!!document.querySelector('#summaryHistoryList .history-row') ||
        document.querySelector('#summaryHistoryMessage').textContent === '暂无新增、成功或失败记录'`), 5000);
      check('只看有变化可加载', filtered);
      await evaluate(`document.querySelector('#summaryHistoryList .history-row > summary')?.click()`);
      await sleep(120);
      await evaluate(`document.querySelector('#summaryHistory').scrollIntoView({block:'center',behavior:'instant'})`);
      check('手机历史列表不横向溢出', await evaluate(`[...document.querySelectorAll('#summaryHistory, #summaryHistory .history-row, #summaryHistory .history-group ul')].every(el => el.scrollWidth <= el.clientWidth + 1)`));
      await shoot('history-mobile.png');
    }
    await evaluate(`window.scrollTo({top:0,behavior:'instant'})`);
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await evaluate(`document.querySelector('#summaryBreakdown').scrollIntoView({block:'center',behavior:'instant'})`);
    await shoot('history-desktop.png');
    // 在隔离浏览器里检查失败行与刷新，模拟数据不写入实际日志。
    check('补齐明细含仓库链接和中文失败原因，刷新保留展开中的记录', await evaluate(`(async () => {
      const { createSummaryHistory } = await import('./src/data/summary-history.js');
      const root = document.querySelector('#summaryBreakdown').cloneNode(true);
      root.querySelector('#summaryHistoryList').replaceChildren();
      const sample = { at:'2026-12-27T08:15:00Z',status:'complete',added:2,generated:1,failed:1,
        details:{added:['org/one','org/two'],generated:['org/one'],failed:[{fullName:'org/two',reason:'未找到 README'}]} };
      let runs = [sample];
      const tick = createSummaryHistory(root, document, async () => ({runs}));
      await tick();
      const row = root.querySelector('.history-row');
      row.open = true;
      await new Promise(resolve => setTimeout(resolve, 50));
      runs = [{...sample, at:'2026-12-27T08:30:00Z'},sample];
      await tick();
      return row.open && row === root.querySelector('.history-row:last-child') &&
        row.querySelectorAll('a').length === 4 &&
        row.querySelector('.history-failed a').href === 'https://github.com/org/two' &&
        row.querySelector('.history-failed li span').textContent === '未找到 README';
    })()`));
    await evaluate(`document.querySelector('#summaryHistoryToggle').click()`);
    // CI 没有真实分类补齐记录时，也要验证默认失败名单和四个结果分组的切换。
    check('分类历史区分 DeepSeek 与规则，展示失败原因、复查时间，刷新保留搜索条件', await evaluate(`(async () => {
      const { createCategoryHistory } = await import('./src/data/category-history.js');
      const root = document.querySelector('#categoryMonitor').cloneNode(true);
      root.querySelector('#categoryHistoryList').replaceChildren();
      root.querySelector('#categoryHistory').hidden = false;
      const items = [
        {fullName:'org/one', status:'classified', categoryLabel:'游戏与模组'},
        {fullName:'org/two', status:'failed', reason:'模型请求超时', retryAt:'2026-12-27T10:00:00Z'},
        {fullName:'org/three', status:'missing', reason:'未找到 README'},
        {fullName:'org/four', status:'unclear', reason:'用途不明确'},
      ];
      const run = {at:'2026-12-27T08:15:00Z', planned:4, attempted:4, classified:1, failed:1, missing:1, unclear:1, items};
      const model = {...run, engine:'deepseek', planned:5, attempted:5, failed:2,
        items:[...items, {fullName:'org/five', status:'failed', reason:'README 读取失败'}]};
      let runs = [model];
      const tick = createCategoryHistory(root, document, async () => ({runs}));
      await tick();
      const row = root.querySelector('.history-row');
      row.querySelector('summary').click();
      await new Promise(resolve => setTimeout(resolve, 50));
      if (!row.open || row.querySelector('.category-engine')?.textContent !== 'DeepSeek 复核'
          || !row.querySelector('[data-result="failed"]')?.textContent.includes('处理失败')
          || !row.querySelector('[data-result="unclear"]')?.textContent.includes('尚未确定')
          || !row.querySelector('.history-failed li:last-child')?.textContent.includes('README 读取失败')
          || !row.querySelector('.history-failed time')?.textContent.includes('2026-12-27 18:00')) return false;
      const switched = items.every(item => {
        row.querySelector('[data-result="' + item.status + '"]').click();
        const entry = row.querySelector('.history-' + item.status + ' li');
        return entry?.querySelector('a')?.href === 'https://github.com/' + item.fullName
          && entry.textContent.includes(item.categoryLabel || item.reason);
      });
      if (!switched) return false;
      const input = row.querySelector('input');
      input.value = 'four';
      input.dispatchEvent(new Event('input'));
      runs = [{...run, at:'2026-12-27T08:45:00Z'}, model];
      await tick(runs[0].at);
      return row.open && row === root.querySelector('.history-row:last-child')
        && root.querySelector('.history-row:first-child .category-engine')?.textContent === '规则分类'
        && root.querySelector('.history-row:first-child summary')?.textContent.includes('读取失败')
        && row.querySelector('input').value === 'four'
        && row.querySelector('.history-unclear a')?.textContent === 'org/four';
    })()`));

    await clickView('rankings', '从概览进入新建工程榜后只显示该榜');
    await evaluate(`location.hash = 'summaryHistory'`);
    await checkView('#summaryHistory', '从榜单直达补齐历史时显示概览并高亮导航');
    check('补齐历史直达链接可展开列表', await waitForValue(() => evaluate(`!document.querySelector('#summaryHistory').hidden &&
      document.querySelector('#summaryHistoryToggle').getAttribute('aria-expanded') === 'true'`), 3000));
    await clickView('surging', '历史展开时也能切回飙升榜，整块概览隐藏');
    check('切换页面和前进后退无需重载应用', await evaluate('performance.timeOrigin') === initialTime);

    // 直接访问概览时，即使后台已加载榜单，也不会触发按需摘要。
    await navigate(`http://127.0.0.1:${port}/?direct=1#overview`);
    await checkView('#overview', '直接打开概览链接时只显示概览');
    await waitFor(state => state.mode === 'server-lite' && state.collection && state.collection !== 'loading', 10000, '概览直达');
    await sleep(350);
    const direct = await evaluate(STATE);
    check('直接打开概览不请求工程摘要和历史名单', !direct.resources.some(entry =>
      ['/api/readme-summary', '/api/summary-history', '/api/category-history'].includes(entry.path)), direct.resources);
    // 改变查询参数，确保重新加载文档，覆盖首次访问与页内 hash 切换的差异。
    for (const view of ['business', 'summaryHistory', 'categoryHistory', 'yearly', 'opportunity', 'more', 'activity']) {
      // 在手机视口重新加载，独立验证默认年份和日期，不沿用桌面上切换后的状态。
      const mobile = view === 'yearly' || view === 'activity';
      if (mobile) await send('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: true });
      await navigate(`http://127.0.0.1:${port}/?direct=${view}#${view}`);
      if (view === 'more') await checkView('#yearly', '旧版更多视角链接重定向到年度总星榜');
      else await checkView('#' + view, '直接访问链接只显示目标页面 ' + view);
      if (mobile) {
        await waitFor(state => state.mode === 'server-lite' && state.directoryRows >= minDirectoryRows, 10000, '手机直达数据 ' + view);
        if (view === 'yearly') await checkYearly(true);
        else await checkActivity(true);
        await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
      }
    }

    // 2) 限速：预计算首屏可见，接口数据随后到达
    const { identifier } = await send('Page.addScriptToEvaluateOnNewDocument', { source: PREPAINT_SCRIPT });
    await send('Network.emulateNetworkConditions', { offline: false, latency: 30, downloadThroughput: 120 * 1024, uploadThroughput: 100 * 1024 });
    await navigate(`http://127.0.0.1:${port}/?slow=1`);
    const observed = await waitForValue(() => evaluate('window.__pulseFirstPaint || null'), 30000);
    if (observed) {
      report.firstPaint = observed;
    } else {
      report.firstPaint = await waitFor((state) => state.precomputed && state.surgeRows > 0, 30000, '预计算首屏', 50);
    }
    await shoot('first-paint.png');
    check('预计算首屏独立可见', report.firstPaint.precomputed && report.firstPaint.tracked !== '', report.firstPaint);
    await send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
    await send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    report.liteLoaded = await waitFor((state) => state.mode === 'server-lite' && state.directoryRows >= minDirectoryRows, 30000, '服务端精简目录');
    check('限速恢复后服务端精简数据完成', report.liteLoaded.directoryRows >= minDirectoryRows && report.liteLoaded.surgeRows > 0, report.liteLoaded);

    // 3) 静态部署（无本地 API）：屏蔽 /api/*，页面进入 static-lite，只取目录索引 + 当前页块。
    // 索引不存在（本地还没重建预计算）时跳过该场景，CI fixture 总会生成索引。
    await send('Network.setBlockedURLs', { urls: ['*/api/*'] });
    if (minStaticRows) {
      await navigate(`http://127.0.0.1:${port}/?static=1`);
      report.staticLite = await waitFor((state) => state.mode === 'static-lite' && state.directoryRows >= minStaticRows && state.surgeRows > 0, 30000, '静态分块精简数据');
      await shoot('static-lite.png');
      const staticPaths = report.staticLite.resources.map((entry) => entry.path);
      check('静态分块模式渲染目录、榜单与业务面板', report.staticLite.directoryRows >= minStaticRows && report.staticLite.surgeRows > 0 && report.staticLite.businessRows > 0 && report.staticLite.tracked !== '', report.staticLite);
      check('静态分块模式不请求 45 MB 全量 JSON', !report.staticLite.resources.some((entry) => entry.name === 'github-snapshot.json'), report.staticLite.resources);
      check('静态分块模式不请求整份 directory.json', !report.staticLite.resources.some((entry) => entry.name === 'directory.json'), report.staticLite.resources);
      check('静态分块模式请求目录索引与块', staticPaths.some((path) => path.endsWith('/directory/index.json')) && staticPaths.some((path) => /\/directory\/chunk-\d+\.json$/.test(path)), report.staticLite.resources);
    } else {
      report.staticLite = { skipped: true, reason: 'src/data/directory/index.json 不存在；先运行 npm run precompute' };
    }

    // 4) 回退：预计算、接口、目录文件与分块都不可用时仍完整加载
    await send('Network.setBlockedURLs', { urls: ['*precomputed.json*', '*directory.json*', '*/api/*', '*src/data/directory/*', '*status.json*'] });
    await navigate(`http://127.0.0.1:${port}/?fallback=1`);
    report.fallback = await waitFor((state) => state.directoryRows > 0 && state.tracked !== '' && state.mode === 'full', 90000, '回退加载');
    await shoot('fallback.png');
    check('预计算/接口/目录缺失时回退完整加载', report.fallback.resources.some((entry) => entry.name === 'github-snapshot.json'), report.fallback);
    check('回退后进入完整模式', report.fallback.mode === 'full', report.fallback);
    check('无监控源时不伪造进度', report.fallback.collection === 'unavailable' && report.fallback.collectionPending === '—'
      && report.fallback.metadataPending === '—'
      && report.fallback.summaryRemaining === '—' && report.fallback.summaryMissing === '—', report.fallback);
    ws.close();
  } catch (error) {
    fatal = error;
  } finally {
    if (chrome?.pid) {
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], { stdio: 'ignore' });
      else chrome.kill('SIGKILL');
    }
    if (server?.pid) {
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(server.pid), '/T', '/F'], { stdio: 'ignore' });
      else server.kill('SIGKILL');
    }
    try { rmSync(profile, { recursive: true, force: true }); } catch { /* Windows 上偶尔仍被占用。 */ }
  }

  if (fatal) {
    report.ok = false;
    report.error = fatal.message;
    writeReport(options.out, report);
    console.log(JSON.stringify({ ok: false, error: fatal.message, out: options.out, port, debugPort }, null, 2));
    process.exitCode = 2;
    return;
  }

  report.failures = failures;
  report.ok = failures.length === 0;
  writeReport(options.out, report);
  console.log(JSON.stringify({
    ok: report.ok,
    failures,
    out: options.out,
    port,
    debugPort,
    expectedDirectoryRows: minDirectoryRows,
    expectedStaticDirectoryRows: minStaticRows,
    firstPaint: report.firstPaint && { tracked: report.firstPaint.tracked, precomputed: report.firstPaint.precomputed, surgeRows: report.firstPaint.surgeRows },
    final: report.final && { mode: report.final.mode, tracked: report.final.tracked, directoryRows: report.final.directoryRows, surgeRows: report.final.surgeRows, businessRows: report.final.businessRows },
    staticLite: report.staticLite && { mode: report.staticLite.mode, skipped: report.staticLite.skipped, reason: report.staticLite.reason, tracked: report.staticLite.tracked, directoryRows: report.staticLite.directoryRows, surgeRows: report.staticLite.surgeRows },
    fallback: report.fallback && { mode: report.fallback.mode, tracked: report.fallback.tracked, directoryRows: report.fallback.directoryRows },
    order: report.order && report.order.map((entry) => `${entry.path}@${entry.start}ms`),
  }, null, 2));
  if (!report.ok) process.exitCode = 1;
}

main().catch((error) => {
  console.error(JSON.stringify({ ok: false, stage: 'args', error: error.message }, null, 2));
  process.exitCode = 2;
});

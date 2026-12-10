// 真实浏览器验收（零依赖）：启动本地静态服务与无头 Chrome，用 CDP 验证
// 1) 有本地 API 时进入服务端精简模式：只请求 precomputed.json + /api/*，不下载 directory.json/全量 JSON；
// 2) 限速下预计算首屏可见；3) 无本地 API 的静态部署进入 static-lite：只取目录索引 + 当前页块；
// 4) API 与目录文件均不可用时回退完整加载。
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
      cwd: ROOT, env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', GITHUB_PULSE_AUTOSYNC: '0' }, stdio: 'ignore',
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

    // 1) 正常网络：服务端精简模式，只走 API，不请求 directory.json 与全量 JSON
    await navigate(`http://127.0.0.1:${port}/`);
    report.final = await waitFor((state) => state.mode === 'server-lite' && state.directoryRows >= minDirectoryRows && state.surgeRows > 0, 30000, '服务端精简数据');
    await shoot('final.png');
    report.order = report.final.resources;
    const apiPaths = new Set(report.final.resources.map((entry) => entry.path));
    check('正常加载不请求 45 MB 全量 JSON', !report.final.resources.some((entry) => entry.name === 'github-snapshot.json'), report.order);
    check('正常加载不请求 16.7 MB directory.json', !report.final.resources.some((entry) => entry.name === 'directory.json'), report.order);
    check('服务端精简模式请求目录与榜单接口', apiPaths.has('/api/directory') && apiPaths.has('/api/boards'), report.order);
    check('服务端目录、榜单与业务面板可见', report.final.directoryRows >= minDirectoryRows && report.final.surgeRows > 0 && report.final.businessRows > 0 && report.final.tracked !== '', report.final);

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
    await send('Network.setBlockedURLs', { urls: ['*precomputed.json*', '*directory.json*', '*/api/*', '*src/data/directory/*'] });
    await navigate(`http://127.0.0.1:${port}/?fallback=1`);
    report.fallback = await waitFor((state) => state.directoryRows > 0 && state.tracked !== '' && state.mode === 'full', 90000, '回退加载');
    await shoot('fallback.png');
    check('预计算/接口/目录缺失时回退完整加载', report.fallback.resources.some((entry) => entry.name === 'github-snapshot.json'), report.fallback);
    check('回退后进入完整模式', report.fallback.mode === 'full', report.fallback);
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

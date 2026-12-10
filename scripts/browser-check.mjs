// 真实浏览器验收（零依赖）：启动本地静态服务与无头 Chrome，用 CDP 验证
// 1) 有本地 API 时进入服务端精简模式：只请求 precomputed.json + /api/*，不下载 directory.json/全量 JSON；
// 2) 限速下预计算首屏可见；3) 页面能完成服务端目录与榜单渲染；4) API 与目录均不可用时回退完整加载。
// 用法: node scripts/browser-check.mjs [--chrome <路径>] [--port 4199] [--debug-port 9333] [--out <目录>]
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms));

function parseArguments(argv) {
  const options = { port: 4199, debugPort: 9333, out: join(ROOT, '.scratch/browser-check'), chrome: null };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index + 1];
    if (argv[index] === '--help' || argv[index] === '-h') { options.help = true; continue; }
    if (argv[index] === '--chrome') { options.chrome = resolve(value); index += 1; }
    else if (argv[index] === '--port') { options.port = Number(value); index += 1; }
    else if (argv[index] === '--debug-port') { options.debugPort = Number(value); index += 1; }
    else if (argv[index] === '--out') { options.out = resolve(value); index += 1; }
    else throw new Error(`未知参数: ${argv[index]}`);
  }
  return options;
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

async function waitForHttp(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { const response = await fetch(url); if (response.ok) return true; } catch { /* 还没起来 */ }
    await sleep(150);
  }
  return false;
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
    resources: resources.filter(entry => /precomputed|github-snapshot|star-history\\.json|star-activity\\.json|directory\\.json|^\\/api\\//.test(entry.path)),
  };
})()`;

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) { console.log('用法: node scripts/browser-check.mjs [--chrome <路径>] [--port 4199] [--debug-port 9333] [--out <目录>]'); return; }
  const chromePath = findChrome(options.chrome);
  if (!chromePath) throw new Error('找不到 Chrome/Edge：用 --chrome 或 CHROME_PATH 指定');
  mkdirSync(options.out, { recursive: true });
  const profile = mkdtempSync(join(tmpdir(), 'pulse-browser-'));
  let server = null;
  let chrome = null;
  let cdp = null;
  const failures = [];
  const report = {};
  const check = (label, ok, detail) => { if (!ok) failures.push({ label, detail }); };

  try {
    server = spawn(process.execPath, ['scripts/serve.mjs'], {
      cwd: ROOT, env: { ...process.env, PORT: String(options.port), HOST: '127.0.0.1', GITHUB_PULSE_AUTOSYNC: '0' }, stdio: 'ignore',
    });
    if (!(await waitForHttp(`http://127.0.0.1:${options.port}/`, 8000))) throw new Error('本地服务未启动');
    chrome = spawn(chromePath, ['--headless=new', `--remote-debugging-port=${options.debugPort}`, '--remote-allow-origins=*',
      `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', 'about:blank'], { stdio: 'ignore' });
    let connected = false;
    for (let attempt = 0; attempt < 40 && !connected; attempt += 1) {
      try { cdp = await connectCdp(options.debugPort); connected = true; } catch { await sleep(250); }
    }
    if (!connected) throw new Error('Chrome CDP 未就绪');
    const { send, evaluate, ws } = cdp;
    await send('Page.enable');
    await send('Network.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });

    const navigate = async (url) => { await send('Page.navigate', { url }); };
    const waitFor = async (predicate, timeoutMs, label) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const state = await evaluate(STATE);
        if (predicate(state)) return state;
        await sleep(250);
      }
      throw new Error(`等待超时: ${label}`);
    };
    const shoot = async (name) => {
      const shot = await send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(join(options.out, name), Buffer.from(shot.data, 'base64'));
    };

    // 1) 正常网络：服务端精简模式，只走 API，不请求 directory.json 与全量 JSON
    await navigate(`http://127.0.0.1:${options.port}/`);
    report.final = await waitFor((state) => state.mode === 'server-lite' && state.directoryRows >= 15 && state.surgeRows > 0, 30000, '服务端精简数据');
    await shoot('final.png');
    report.order = report.final.resources;
    const apiPaths = new Set(report.final.resources.map((entry) => entry.path));
    check('正常加载不请求 45 MB 全量 JSON', !report.final.resources.some((entry) => entry.name === 'github-snapshot.json'), report.order);
    check('正常加载不请求 16.7 MB directory.json', !report.final.resources.some((entry) => entry.name === 'directory.json'), report.order);
    check('服务端精简模式请求目录与榜单接口', apiPaths.has('/api/directory') && apiPaths.has('/api/boards'), report.order);
    check('服务端目录、榜单与业务面板可见', report.final.directoryRows >= 15 && report.final.surgeRows > 0 && report.final.businessRows > 0 && report.final.tracked !== '', report.final);

    // 2) 限速：预计算首屏可见，接口数据随后到达
    await send('Network.emulateNetworkConditions', { offline: false, latency: 30, downloadThroughput: 120 * 1024, uploadThroughput: 100 * 1024 });
    await navigate(`http://127.0.0.1:${options.port}/?slow=1`);
    report.firstPaint = await waitFor((state) => state.precomputed && state.surgeRows > 0, 30000, '预计算首屏');
    await shoot('first-paint.png');
    check('预计算首屏独立可见', report.firstPaint.precomputed && report.firstPaint.tracked !== '', report.firstPaint);
    await send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    report.liteLoaded = await waitFor((state) => state.mode === 'server-lite' && state.directoryRows >= 15, 30000, '服务端精简目录');
    check('限速恢复后服务端精简数据完成', report.liteLoaded.directoryRows >= 15 && report.liteLoaded.surgeRows > 0, report.liteLoaded);

    // 3) 回退：预计算、接口与目录都不可用时仍完整加载
    await send('Network.setBlockedURLs', { urls: ['*precomputed.json*', '*directory.json*', '*/api/*'] });
    await navigate(`http://127.0.0.1:${options.port}/?fallback=1`);
    report.fallback = await waitFor((state) => state.directoryRows > 0 && state.tracked !== '' && state.mode === 'full', 90000, '回退加载');
    await shoot('fallback.png');
    check('预计算/接口/目录缺失时回退完整加载', report.fallback.resources.some((entry) => entry.name === 'github-snapshot.json'), report.fallback);
    check('回退后进入完整模式', report.fallback.mode === 'full', report.fallback);
    ws.close();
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

  report.ok = failures.length === 0;
  writeFileSync(join(options.out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({
    ok: report.ok,
    failures,
    out: options.out,
    firstPaint: report.firstPaint && { tracked: report.firstPaint.tracked, precomputed: report.firstPaint.precomputed, surgeRows: report.firstPaint.surgeRows },
    final: report.final && { mode: report.final.mode, tracked: report.final.tracked, directoryRows: report.final.directoryRows, surgeRows: report.final.surgeRows, businessRows: report.final.businessRows },
    fallback: report.fallback && { mode: report.fallback.mode, tracked: report.fallback.tracked, directoryRows: report.fallback.directoryRows },
    order: report.order && report.order.map((entry) => `${entry.path}@${entry.start}ms`),
  }, null, 2));
  if (!report.ok) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`error: ${error.message}`);
  process.exitCode = 2;
});

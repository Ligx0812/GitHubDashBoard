// 真实浏览器验收（零依赖）：启动本地静态服务与无头 Chrome，用 CDP 验证
// 1) precomputed.json 先于全量 JSON；2) 限速下预计算首屏可见；3) 全量到达后替换；4) 预计算不可用时回退。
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
  const resources = performance.getEntriesByType('resource').map(entry => ({ name: entry.name.split('/').pop(), start: Math.round(entry.startTime) }));
  return {
    tracked: document.querySelector('#trackedCount')?.textContent || '',
    surgeRows: rows('#surgeBoardTable'),
    newRows: rows('#newBoardTable'),
    directoryRows: rows('#repositoryTable'),
    businessRows: rows('#businessTable'),
    precomputed: (document.querySelector('#dataStatus')?.textContent || '').includes('预计算首屏'),
    resources: resources.filter(entry => /precomputed|github-snapshot|star-history\\.json|star-activity\\.json/.test(entry.name)),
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

    // 1) 正常网络：请求顺序 + 全量结果
    await navigate(`http://127.0.0.1:${options.port}/`);
    report.final = await waitFor((state) => state.directoryRows > 0 && !state.precomputed, 45000, '全量加载');
    await shoot('final.png');
    const price = report.final.resources.find((entry) => entry.name === 'precomputed.json');
    const big = report.final.resources.filter((entry) => entry.name !== 'precomputed.json');
    report.order = report.final.resources;
    check('precomputed 先于全量 JSON 请求', Boolean(price && big.length && price.start <= Math.min(...big.map((entry) => entry.start))), report.order);
    check('全量加载完成', report.final.directoryRows > 0 && report.final.tracked !== '', report.final);

    // 2) 限速：预计算首屏可见，全量仍在加载
    await send('Network.emulateNetworkConditions', { offline: false, latency: 30, downloadThroughput: 300 * 1024, uploadThroughput: 100 * 1024 });
    await navigate(`http://127.0.0.1:${options.port}/?slow=1`);
    report.firstPaint = await waitFor((state) => state.precomputed && state.surgeRows > 0, 20000, '预计算首屏');
    await shoot('first-paint.png');
    check('预计算首屏独立可见', report.firstPaint.precomputed && report.firstPaint.tracked !== '', report.firstPaint);
    await send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    report.replaced = await waitFor((state) => !state.precomputed && state.directoryRows > 0, 45000, '全量替换');
    check('全量数据替换预计算', report.replaced.directoryRows > 0, report.replaced);

    // 3) 回退：预计算不可用时仍完整加载
    await send('Network.setBlockedURLs', { urls: ['*precomputed.json*'] });
    await navigate(`http://127.0.0.1:${options.port}/?fallback=1`);
    report.fallback = await waitFor((state) => state.directoryRows > 0 && state.tracked !== '', 45000, '回退加载');
    await shoot('fallback.png');
    check('预计算缺失时回退', report.fallback.directoryRows > 0, report.fallback);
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
    firstPaint: report.firstPaint && { tracked: report.firstPaint.tracked, surgeRows: report.firstPaint.surgeRows, businessRows: report.firstPaint.businessRows },
    final: report.final && { tracked: report.final.tracked, directoryRows: report.final.directoryRows },
    fallback: report.fallback && { tracked: report.fallback.tracked, directoryRows: report.fallback.directoryRows },
    order: report.order && report.order.map((entry) => `${entry.name}@${entry.start}ms`),
  }, null, 2));
  if (!report.ok) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`error: ${error.message}`);
  process.exitCode = 2;
});

// 运行状态汇总：采集、覆盖率、预计算/目录年龄、调度任务与数据库校验结果。
// 只读本地文件与可选的 SQLite 工作副本，不发网络请求。
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SURGE_BOARDS } from '../src/data/github-data.js';
import { coversLatestWindow } from '../src/data/star-activity.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PRECOMPUTED_MAX_AGE_MS = 6 * 3_600_000;

async function readJson(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); } catch { return null; }
}
async function fileBytes(path) {
  try { return (await stat(path)).size; } catch { return null; }
}
function fresh(document, now, maxAgeMs = PRECOMPUTED_MAX_AGE_MS) {
  const generated = Date.parse(document?.generatedAt || '');
  return Number.isFinite(generated) && now - generated <= maxAgeMs;
}

// 新部署可能还没有星史。仅当协调器确认当期有可排名的工程时，才要求派生文件跟上该日界。
function coveredCutoff(completion, now) {
  if (!coversLatestWindow(completion?.cutoff, now) || completion.staleWindow || !Array.isArray(completion.boards)) return null;
  const cutoff = Date.parse(completion.cutoff);
  const covered = completion.boards.some(board =>
    SURGE_BOARDS.some(config => config.id === board?.id) && Number.isSafeInteger(board.eligible)
    && board.eligible > 0 && Date.parse(board.windowEnd) === cutoff);
  return covered ? cutoff : null;
}

export async function buildStatus({ root = ROOT, now = Date.now() } = {}) {
  const dataDir = join(resolve(root), 'src/data');
  const scratch = join(resolve(root), '.scratch/scheduled-sync');
  const snapshot = await readJson(join(dataDir, 'github-snapshot.json'));
  const precomputed = await readJson(join(dataDir, 'precomputed.json'));
  const directory = await readJson(join(dataDir, 'directory.json'));
  const latest = await readJson(join(scratch, 'latest-status.json'));
  const lastStart = await readJson(join(scratch, 'last-start.json'));
  const daily = await readJson(join(scratch, 'daily-state.json'));
  const reasons = [];
  if (!snapshot) reasons.push('missing-snapshot');
  const cutoff = coveredCutoff(latest?.completion, now);
  for (const [name, document] of Object.entries({ precomputed, directory })) {
    if (!fresh(document, now)) reasons.push(`stale-${name}`);
    else if (cutoff !== null) {
      const end = Date.parse(document.windowEnd);
      if (!Number.isFinite(end)) reasons.push(`missing-${name}-window`);
      else if (end < cutoff) reasons.push(`lagging-${name}-window`);
    }
  }
  if (latest?.status && !['complete', 'partial'].includes(latest.status)) reasons.push(`scheduler-${latest.status}`);
  const projects = Array.isArray(snapshot?.projects) ? snapshot.projects : null;
  const status = {
    schemaVersion: 1,
    generatedAt: new Date(now).toISOString(),
    healthy: reasons.length === 0,
    reasons,
    data: {
      fetchedAt: snapshot?.fetchedAt || null,
      projects: projects ? projects.length : null,
      available: projects ? projects.filter(project => project.availability === 'available').length : null,
      coverage: snapshot?.coverage || null,
    },
    precomputed: {
      generatedAt: precomputed?.generatedAt || null,
      windowEnd: precomputed?.windowEnd || null,
      bytes: await fileBytes(join(dataDir, 'precomputed.json')),
      directoryBytes: await fileBytes(join(dataDir, 'directory.json')),
    },
    scheduler: {
      lastStart: lastStart?.startedAt || null,
      latestStatus: latest?.status || null,
      dailyState: daily || null,
    },
  };
  return status;
}

async function writeAtomic(path, text) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, text, 'utf8');
    for (let attempt = 0; ; attempt += 1) {
      try { await rename(temporary, path); break; } catch (error) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 6) throw error;
        await new Promise(resolveDelay => setTimeout(resolveDelay, 50 * 2 ** attempt));
      }
    }
  } finally {
    try { await unlink(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

export async function writeStatus({ root = ROOT, out = null, now = Date.now() } = {}) {
  const status = await buildStatus({ root, now });
  const path = out ? resolve(out) : join(resolve(root), 'src/data/status.json');
  await writeAtomic(path, `${JSON.stringify(status, null, 2)}\n`);
  return { status, path };
}

function usage() {
  return `用法: node scripts/status.mjs [--root <目录>] [--out <文件>] [--write]

输出运行状态 JSON（采集/覆盖率/预计算与目录年龄/调度任务）。
  --write   写入 src/data/status.json（默认只打印）`;
}

async function main() {
  const argv = process.argv.slice(2);
  const options = { root: ROOT, out: null, write: false };
  try {
    for (let index = 0; index < argv.length; index += 1) {
      const arg = argv[index];
      if (arg === '--help' || arg === '-h') { console.log(usage()); return; }
      if (arg === '--write') { options.write = true; continue; }
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new Error(`${arg} 缺少参数`);
      index += 1;
      if (arg === '--root') options.root = resolve(value);
      else if (arg === '--out') options.out = resolve(value);
      else throw new Error(`未知参数: ${arg}`);
    }
  } catch (error) {
    console.error(`error: ${error.message}\n\n${usage()}`);
    process.exitCode = 2;
    return;
  }
  try {
    if (options.write) {
      const result = await writeStatus(options);
      console.log(JSON.stringify({ stage: 'status', path: result.path, ...result.status }));
    } else {
      console.log(JSON.stringify(await buildStatus(options)));
    }
  } catch (error) {
    console.error(`error: ${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();

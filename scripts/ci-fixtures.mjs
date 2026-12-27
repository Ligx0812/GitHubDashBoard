// CI 专用 fixture 生成器（零依赖）：在干净检出上写出确定性的三个数据集，
// 再调用真实的预计算实现生成 precomputed.json、directory.json 与目录索引/块，供 npm run browser:check 使用。
//
// 数据日期全部相对同一个 now 计算，因此同一 now 的重复运行逐字节一致；
// 生成的官方历史覆盖最近五个统计周，weekAdded / threeDayAdded 等指标与榜单均为已知值。
// 安全约束：真实数据集（约 45 MB）不会被覆盖——快照超过 1 MB 时必须显式传 --force。
// 用法: node scripts/ci-fixtures.mjs [--root <目录>] [--force] [--json]
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writePrecomputed } from '../src/data/precompute.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DAY = 86_400_000;
const HOUR = 3_600_000;
const WEEK = 7 * DAY;
// 真实快照约 45 MB；任何超过 1 MB 的既有快照都按真实数据集处理。
export const REAL_DATASET_MIN_BYTES = 1024 * 1024;
export const SNAPSHOT_FILE = 'github-snapshot.json';
export const HISTORY_FILE = 'star-history.json';
export const ACTIVITY_FILE = 'star-activity.json';

const iso = (value) => new Date(value).toISOString();
const utcDate = (value) => iso(value).slice(0, 10);
const sum = (values) => values.reduce((total, value) => total + value, 0);

// 8 个样例工程：全部可用、近三年创建（1–20 天前）、近 24 小时内推送，
// 覆盖多个分类，其中两个带电商 / 直播电商业务信号，保证业务面板非空。
const PROJECTS = [
  { repo: 'ci-sample/lumen-store', ageDays: 2, stars: 5200, forks: 210, openIssues: 12, language: 'TypeScript', license: 'MIT',
    topics: ['react', 'frontend', 'e-commerce', 'shopping-cart'],
    description: 'Headless e-commerce storefront with checkout and order management for small shops.' },
  { repo: 'ci-sample/atlas-live', ageDays: 3, stars: 3100, forks: 140, openIssues: 7, language: 'TypeScript', license: 'Apache-2.0',
    topics: ['live-commerce', 'live-shopping', 'streaming', 'react'],
    description: '直播电商中控台：直播带货、直播运营与实时互动工具。' },
  { repo: 'ci-sample/vector-mind', ageDays: 4, stars: 8600, forks: 420, openIssues: 21, language: 'Python', license: 'Apache-2.0',
    topics: ['llm', 'agents', 'mcp'],
    description: 'Agent runtime and evaluation harness for large language models.' },
  { repo: 'ci-sample/container-forge', ageDays: 6, stars: 1400, forks: 96, openIssues: 5, language: 'Go', license: 'MIT',
    topics: ['kubernetes', 'docker', 'devops'],
    description: 'Self-hosted Kubernetes tooling and container build helpers.' },
  { repo: 'ci-sample/metric-lens', ageDays: 7, stars: 980, forks: 64, openIssues: 3, language: 'Rust', license: 'Apache-2.0',
    topics: ['analytics', 'sql', 'visualization'],
    description: 'SQL analytics notebook with time series visualization.' },
  { repo: 'ci-sample/pocket-android', ageDays: 9, stars: 720, forks: 41, openIssues: 4, language: 'Kotlin', license: 'MIT',
    topics: ['android', 'ios', 'mobile'],
    description: 'Cross-platform mobile companion app for the dashboard.' },
  { repo: 'ci-sample/git-guard', ageDays: 13, stars: 640, forks: 33, openIssues: 2, language: 'Rust', license: 'GPL-3.0',
    topics: ['security', 'scanner', 'sast'],
    description: 'Static analysis scanner for secrets and vulnerable dependencies.' },
  { repo: 'ci-sample/notes-wisp', ageDays: 20, stars: 450, forks: 18, openIssues: 1, language: 'JavaScript', license: 'MIT',
    topics: ['notes', 'automation', 'cli'],
    description: 'CLI note taking and workflow automation for the terminal.' },
];

function projectRow({ repo, ageDays, stars, forks, openIssues, language, license, topics, description }, index, now) {
  const createdAt = now - ageDays * DAY;
  return {
    id: repo,
    fullName: repo,
    name: repo.split('/')[1],
    description,
    language,
    topics,
    stars,
    forks,
    openIssues,
    contributors: null,
    provenance: 'ci-fixture',
    license,
    createdAt: iso(createdAt),
    pushedAt: iso(now - (2 + index) * HOUR),
    fetchedAt: iso(now - HOUR),
    availability: 'available',
  };
}

// 最近五个官方统计周（以最近完整统计日为锚点向前推），每天的新增写死为 1–4，
// 创建日之前的整天补 0（仓库不可能在创建前获得 Star），其余日期全部已知。
function activityRecord(createdAt, index, now) {
  const midnight = Math.floor(now / DAY) * DAY;
  // 锚点比 now 再早一个统计周：无论生成时刻落在 UTC 一天中的哪个时段，
  // 汇总后的统计截止时刻都稳定为「昨天 00:00 UTC」，三天 / 七天窗口因此可预期。
  const anchor = midnight - 8 * DAY;
  const weeks = Array.from({ length: 5 }, (_, weekIndex) => {
    const weekStart = anchor - weekIndex * WEEK;
    const days = Array.from({ length: 7 }, (_, dayIndex) => {
      const dayStart = weekStart + dayIndex * DAY;
      if (dayStart + DAY <= createdAt) return 0;
      return 1 + ((index * 3 + weekIndex + dayIndex) % 4);
    });
    return { week: weekStart / 1000, total: sum(days), days };
  });
  return { source: 'github-star-history', fetchedAt: iso(now - HOUR), weeks };
}

// 精确 UTC 日基线：今天、昨天、7 天前、30 天前各有一次成功采样，
// 让完整模式下的 today/week/month 净增也都有确定值。
function historyRecord(stars, index, now) {
  const sampled = now - HOUR;
  return {
    [utcDate(sampled)]: stars,
    [utcDate(sampled - DAY)]: stars - 1 - index,
    [utcDate(sampled - WEEK)]: stars - 7 - index,
    [utcDate(sampled - 30 * DAY)]: stars - 30 - index,
  };
}

/** 构造三个数据集的纯函数，便于测试与重复运行。 */
export function buildFixtureDatasets({ now = Date.now() } = {}) {
  const nowMs = Number.isFinite(now) ? Math.trunc(now) : Date.now();
  const projects = PROJECTS.map((project, index) => projectRow(project, index, nowMs));
  const repositories = {};
  const history = {};
  PROJECTS.forEach((project, index) => {
    const created = Date.parse(projects[index].createdAt);
    repositories[project.repo] = activityRecord(created, index, nowMs);
    history[project.repo] = historyRecord(project.stars, index, nowMs);
  });
  return {
    snapshot: {
      schemaVersion: 1,
      source: 'cached',
      fetchedAt: iso(nowMs),
      coverage: { scope: 'ci-fixture' },
      projects,
    },
    history,
    starActivity: { schemaVersion: 1, repositories, status: {} },
  };
}

function assertOverwriteAllowed(root, force) {
  const path = join(resolve(root), 'src', 'data', SNAPSHOT_FILE);
  if (!existsSync(path)) return { existingBytes: 0, overwritten: false };
  const { size } = statSync(path);
  if (size > REAL_DATASET_MIN_BYTES && !force) {
    throw new Error(`检测到 ${size} 字节的真实数据集（${path}）；ci-fixtures 只用于 CI，覆盖真实数据必须显式加 --force`);
  }
  return { existingBytes: size, overwritten: true };
}

function writeJson(path, value) {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  writeFileSync(path, text, 'utf8');
  return Buffer.byteLength(text);
}

/**
 * 写出 fixture 数据集并调用真实预计算，返回 JSON 摘要。
 * 同一 now 的重复运行结果逐字节一致；真实数据集需要 force 才允许覆盖。
 */
export async function writeCiFixtures({ root = ROOT, now = Date.now(), force = false } = {}) {
  const rootPath = resolve(root);
  const dataDir = join(rootPath, 'src', 'data');
  const safety = assertOverwriteAllowed(rootPath, force);
  const nowMs = Number.isFinite(now) ? Math.trunc(now) : Date.now();
  const datasets = buildFixtureDatasets({ now: nowMs });
  mkdirSync(dataDir, { recursive: true });
  const bytes = {
    [SNAPSHOT_FILE]: writeJson(join(dataDir, SNAPSHOT_FILE), datasets.snapshot),
    [HISTORY_FILE]: writeJson(join(dataDir, HISTORY_FILE), datasets.history),
    [ACTIVITY_FILE]: writeJson(join(dataDir, ACTIVITY_FILE), datasets.starActivity),
  };
  const precomputed = await writePrecomputed({ root: rootPath, source: 'json', now: nowMs });
  bytes['precomputed.json'] = precomputed.bytes;
  bytes['directory.json'] = precomputed.directoryBytes;
  // 静态分块精简模式的索引与块（fixture 只有 8 个工程，因此固定一块），一并列入摘要便于测试核对。
  const directoryDirectory = join(dataDir, 'directory');
  const staticNames = readdirSync(directoryDirectory)
    .filter((name) => name === 'index.json' || /^chunk-\d{3,}\.json$/.test(name))
    .sort((left, right) => (left === 'index.json' ? -1 : right === 'index.json' ? 1 : left.localeCompare(right)));
  for (const name of staticNames) bytes[`directory/${name}`] = statSync(join(directoryDirectory, name)).size;
  const files = Object.keys(bytes);
  return {
    ok: true,
    root: rootPath,
    now: iso(nowMs),
    fixtureProjects: datasets.snapshot.projects.length,
    projects: precomputed.projects,
    directoryChunks: precomputed.directoryChunks,
    files,
    paths: files.map((name) => join(dataDir, name)),
    bytes,
    windowEnd: precomputed.windowEnd,
    boards: precomputed.boards,
    source: precomputed.source,
    existingBytes: safety.existingBytes,
    overwritten: safety.overwritten,
  };
}

function usage() {
  return `用法: node scripts/ci-fixtures.mjs [选项]

CI 专用：在干净检出上写出确定性的 fixture 数据集，并生成 precomputed.json / directory.json /
directory/index.json 与 chunk-xxx.json。

选项:
  --root <目录>    仓库根目录（默认脚本所在仓库）
  --force          允许覆盖超过 1 MB 的真实快照（CI 不需要）
  --json           以 JSON 输出（默认）
  --help           显示本帮助`;
}

export function parseArguments(argv) {
  const options = { root: null, force: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    if (arg === '--force') { options.force = true; continue; }
    if (arg === '--json') continue;
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`${arg} 缺少参数`);
    index += 1;
    if (arg === '--root') options.root = resolve(value);
    else throw new Error(`未知参数: ${arg}`);
  }
  return options;
}

async function main() {
  let options;
  try {
    options = parseArguments(process.argv.slice(2));
  } catch (error) {
    console.error(`error: ${error.message}\n\n${usage()}`);
    process.exitCode = 2;
    return;
  }
  if (options.help) { console.log(usage()); return; }
  const startedAt = performance.now();
  try {
    const summary = await writeCiFixtures({ root: options.root ?? ROOT, force: options.force });
    console.log(JSON.stringify({ stage: 'ci-fixtures', elapsedMs: Math.round(performance.now() - startedAt), ...summary }));
  } catch (error) {
    console.error(`error: ${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();

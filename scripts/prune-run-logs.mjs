import { readdir, stat, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 运行日志保留策略：`.scratch/scheduled-sync` 每轮写一对 `<时间戳>[-watch][-error].log`，
// 长期运行会累积数千个文件与数百 MB 历史。这里只清理明确命名的运行日志，
// 以及 `coverage.jsonl.prev` 这一份覆盖日志备份；任务定义、状态、日档和 jsonl 证据一律不动。
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_DIR = join(ROOT, '.scratch/scheduled-sync');
export const RUN_LOG = /^\d{4}-\d{2}-\d{2}-\d{6}(?:-watch)?(?:-readme-categories)?(?:-error)?\.log$/;
export const DEFAULT_KEEP_RUNS = 200;
export const DEFAULT_MAX_AGE_DAYS = 14;
export const DEFAULT_COVERAGE_BACKUP_MAX_MB = 64;
const MB = 1024 * 1024;
const DAY_MS = 86_400_000;

function positiveInteger(value, name) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) throw new Error(`${name} 必须是非负整数`);
  return number;
}

/**
 * 删除超量或过期的运行日志，并限制覆盖日志备份体积。
 * 返回统计信息；dryRun 时只统计不删除。目录不存在时返回全零，不报错。
 */
export async function pruneRunLogs(directory, {
  keepRuns = DEFAULT_KEEP_RUNS,
  maxAgeDays = DEFAULT_MAX_AGE_DAYS,
  coverageBackupMaxMb = DEFAULT_COVERAGE_BACKUP_MAX_MB,
  now = Date.now(),
  dryRun = false,
} = {}) {
  const keep = positiveInteger(keepRuns, '--keep-runs');
  const ageDays = positiveInteger(maxAgeDays, '--max-age-days');
  const backupMaxBytes = positiveInteger(coverageBackupMaxMb, '--coverage-backup-max-mb') * MB;
  const target = resolve(directory);

  let entries;
  try {
    entries = await readdir(target, { withFileTypes: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { directory: target, scanned: 0, kept: 0, deleted: 0, freedBytes: 0, coverageBackupDeleted: null, dryRun };
  }

  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || !RUN_LOG.test(entry.name)) continue;
    const path = join(target, entry.name);
    const info = await stat(path);
    files.push({ name: entry.name, path, mtimeMs: info.mtimeMs, size: info.size });
  }
  // 文件名就是时间戳，先按修改时间再按名称稳定排序，最新的排在最前。
  files.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  const cutoff = now - ageDays * DAY_MS;
  const deleted = [];
  let freedBytes = 0;
  for (const [index, file] of files.entries()) {
    const overKeep = index >= keep;
    const expired = ageDays > 0 && file.mtimeMs < cutoff;
    if (!overKeep && !expired) continue;
    if (!dryRun) await unlink(file.path);
    deleted.push({ name: file.name, reason: overKeep ? 'over-keep-runs' : 'expired', bytes: file.size });
    freedBytes += file.size;
  }

  let coverageBackupDeleted = null;
  const coverageBackup = join(target, 'coverage.jsonl.prev');
  try {
    const info = await stat(coverageBackup);
    if (info.size > backupMaxBytes) {
      if (!dryRun) await unlink(coverageBackup);
      coverageBackupDeleted = { name: 'coverage.jsonl.prev', bytes: info.size, limitBytes: backupMaxBytes };
      freedBytes += info.size;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  return {
    directory: target,
    scanned: files.length,
    kept: files.length - deleted.length,
    deleted: deleted.length,
    freedBytes,
    coverageBackupDeleted,
    dryRun,
  };
}

function usage() {
  return `用法: node scripts/prune-run-logs.mjs [选项]

  --dir <路径>                日志目录（默认 <仓库>/.scratch/scheduled-sync）
  --keep-runs <数量>          保留最近多少轮日志（默认 ${DEFAULT_KEEP_RUNS}）
  --max-age-days <天数>       删除超过多少天的日志（默认 ${DEFAULT_MAX_AGE_DAYS}，0 表示不按日期删除）
  --coverage-backup-max-mb <MB>  coverage.jsonl.prev 上限（默认 ${DEFAULT_COVERAGE_BACKUP_MAX_MB}）
  --dry-run                   只输出将删除的内容，不改动文件
  --json                      以 JSON 输出统计（默认）`;
}

function parseArguments(argv) {
  const options = {
    directory: DEFAULT_DIR,
    keepRuns: DEFAULT_KEEP_RUNS,
    maxAgeDays: DEFAULT_MAX_AGE_DAYS,
    coverageBackupMaxMb: DEFAULT_COVERAGE_BACKUP_MAX_MB,
    dryRun: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) throw new Error(`${flag} 缺少参数`);
      index += 1;
      return next;
    };
    switch (flag) {
      case '--dir': options.directory = resolve(value()); break;
      case '--keep-runs': options.keepRuns = positiveInteger(value(), '--keep-runs'); break;
      case '--max-age-days': options.maxAgeDays = positiveInteger(value(), '--max-age-days'); break;
      case '--coverage-backup-max-mb': options.coverageBackupMaxMb = positiveInteger(value(), '--coverage-backup-max-mb'); break;
      case '--dry-run': options.dryRun = true; break;
      case '--json': break;
      case '--help': case '-h': options.help = true; break;
      default: throw new Error(`未知参数: ${flag}`);
    }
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
  if (options.help) {
    console.log(usage());
    return;
  }
  try {
    const summary = await pruneRunLogs(options.directory, options);
    console.log(JSON.stringify({ stage: 'prune-logs', ...summary }));
  } catch (error) {
    console.error(`error: ${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();

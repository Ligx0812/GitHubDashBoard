import { localDay, readDailyUsage } from './deepseek-summary.mjs';
import { createSummaryCoverage } from './summary-coverage.mjs';
import { summaryTargets } from './summary-priority.mjs';
import { readLastBackfill } from './summary-runs.mjs';

// 与后台同用服务端自然日。读进度不查密钥、不抓 README，也不创建任何额度文件。
export function createSummaryStatus({ cacheDir, loadDirectory, now = Date.now }) {
  const coverage = createSummaryCoverage(cacheDir);
  const targetCoverage = createSummaryCoverage(cacheDir);
  let pending, targets;
  // 与无筛选榜单使用同一目录版本和统计日。按需请求只检查四个板块的缓存。
  function targetDirectory(directory) {
    const time = now();
    const day = Math.floor(time / 86400000);
    if (targets?.directory !== directory || targets?.day !== day) {
      targets = { directory, day, ...summaryTargets(directory, time) };
    }
    return targets;
  }
  async function read(backfillScheduled) {
    const date = new Date(now());
    const day = localDay(date);
    const midnight = new Date(date);
    midnight.setHours(24, 0, 0, 0);
    // 仅用于兼容旧版 23 点补齐时期的空白记录。新额度文件直接记录来源。
    const directory = Promise.resolve().then(loadDirectory);
    const [usage, counts, selected, lastBackfill] = await Promise.all([
      readDailyUsage(cacheDir, day, { legacyBeforeHour: 23 }).catch(() => null),
      directory.then(coverage).catch(() => null),
      directory.then(targetDirectory).then(targetCoverage).catch(() => null),
      readLastBackfill(cacheDir).catch(() => null),
    ]);
    const { groups = null, ...focus } = selected || {};
    return { day, resetAt: midnight.toISOString(), backfillMode: backfillScheduled ? 'on-publication' : null,
      usage: now() < midnight.getTime() ? usage : null, coverage: counts, focus: selected ? focus : null, groups, lastBackfill };
  }
  const status = backfillScheduled => pending ??= read(backfillScheduled).finally(() => { pending = null; });
  status.focusMissing = async () => (await targetCoverage(targetDirectory(await loadDirectory()))).missing;
  status.reserveFor = async (project, alreadyCovered) => {
    const selected = targetDirectory(await loadDirectory());
    if (!alreadyCovered && selected.projects.some(p => p.fullName === project.fullName && p.createdAt === project.createdAt)) return 0;
    return (await targetCoverage(selected)).missing;
  };
  return status;
}

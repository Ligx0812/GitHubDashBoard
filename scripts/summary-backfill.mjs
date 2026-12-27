import { watch } from 'node:fs';
import { appendFile, mkdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { localDay } from './deepseek-summary.mjs';
import { prioritizedProjects } from './summary-priority.mjs';
import { saveBackfillRun } from './summary-runs.mjs';

const CHECK_MS = 30_000;

// 只在当前版本内记住完成状态。发布或换日时从最新榜单重算，缓存和额度均以磁盘为准。
export function createBackfillTick({ loadEntry, run, now = () => new Date() }) {
  let running = false, requested = false;
  let exhaustedDay, last;
  return async function tick() {
    // 一轮中收到多次通知，结束后只检查最新目录。
    requested = true;
    if (running) return;
    running = true;
    try {
      while (requested) {
        requested = false;
        const date = now();
        const day = localDay(date);
        if (exhaustedDay === day) return;
        const { version, value } = await loadEntry();
        const same = last?.day === day && last.version === version;
        if (same && date.getTime() < last.nextCheck) continue;
        const isCurrent = async () => (await loadEntry()).version === version;
        const result = await run(day, value, isCurrent);
        if (result.status === 'quota-used') exhaustedDay = day;
        else if (result.status === 'complete') last = { day, version, nextCheck: Infinity };
        else if (result.status === 'superseded') requested = true;
        else if (result.status === 'paused') {
          // 缺密钥、网络故障等按版本退避，新发布不会被上个版本的重试计时挡住。
          const delay = same ? Math.min(last.delay * 2, 15 * 60_000) : 60_000;
          last = { day, version, delay, nextCheck: now().getTime() + delay };
        }
      }
    } finally {
      running = false;
    }
  };
}

export function startSummaryBackfill({ run, cacheDir, directoryPath, loadEntry, afterComplete }) {
  // Windows 常驻任务的控制台输出可能受宿主编码或重定向影响，另存一份 UTF-8 记录。
  async function record(event) {
    const line = JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...event });
    try {
      await mkdir(cacheDir, { recursive: true });
      await appendFile(join(cacheDir, 'backfill.jsonl'), line + '\n', 'utf8');
    } catch {
      console.log('[README 补齐]', line);
    }
  }
  const tick = createBackfillTick({ loadEntry, run: async (day, directory, isCurrent) => {
    const targets = prioritizedProjects(directory, Date.now());
    const result = await run(day, directory, isCurrent, targets);
    const event = { ...result, at: new Date().toISOString(), publishedAt: directory.generatedAt };
    const saved = await saveBackfillRun(cacheDir, targets, event, directory.categoryReview === true)
      .catch(() => ({ ...event, added: null }));
    if (saved) await record(saved);
    if (result.status === 'complete') afterComplete?.({ day, directory, isCurrent });
    return result;
  } });
  const check = () => tick().catch(() => record({ status: 'error' }));
  void record({ status: 'enabled', mode: 'on-publication', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });

  // 采集器以 rename 发布完整目录。监听父目录才能跟随下一次替换，忽略临时文件和静态分块。
  let timer;
  try {
    const file = basename(directoryPath);
    const watcher = watch(dirname(directoryPath), { persistent: false }, (_, name) => {
      if (name && name !== file) return;
      clearTimeout(timer);
      timer = setTimeout(check, 100).unref();
    });
    watcher.on('error', () => {
      watcher.close();
      void record({ status: 'polling' });
    });
  } catch {
    void record({ status: 'polling' });
  }
  // 弥补错过的文件通知、服务重启和午夜额度重置，不依赖页面访问。
  setInterval(check, CHECK_MS).unref();
  void check();
}

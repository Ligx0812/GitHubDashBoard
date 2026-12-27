import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { generateDeepSeekSummary, localDay, modelFailureReason, readDailyQuota } from './deepseek-summary.mjs';
import { prioritizedProjects } from './summary-priority.mjs';
import { fetchPublicReadme, readmeExcerpt } from '../src/data/github-data.js';
import { summarizeByExtraction } from '../src/data/project-summary.js';

const HOUR = 3600000;
const digest = value => createHash('sha256').update(value).digest('hex');
export const projectId = project => digest(project.fullName.toLowerCase() + '|' + (project.createdAt || ''));
export const hasChinesePurpose = summary => /\p{Script=Han}/u.test(summary?.purpose || '');

async function readCached(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

export function createLocalSummaryService(cacheDir, reserveFor) {
  // 常驻的 Windows 计划任务可能继承旧环境。仅在本机明确启用后，从当前用户环境读取，
  // 密钥只保存在服务进程内存，不作为命令行参数，不写入文件或响应。
  let credential, nextCheck = 0;
  async function getKey() {
    if (process.env.GITHUB_PULSE_DEEPSEEK === '0') return '';
    if (process.env.GITHUB_PULSE_DEEPSEEK === '1') return process.env.DEEPSEEK_API_KEY;
    if (process.platform !== 'win32' || !existsSync(join(cacheDir, 'windows-user.enabled'))) return '';
    if (Date.now() >= nextCheck) {
      nextCheck = Date.now() + 60000;
      credential = promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        "[Environment]::GetEnvironmentVariable('DEEPSEEK_API_KEY', 'User')"], { windowsHide: true, timeout: 5000 })
        .then(({ stdout }) => stdout.trim(), () => '');
    }
    return credential;
  }
  return createSummaryService({ cacheDir, getKey, reserveFor });
}

// 与采集器的快照、SQLite 及同步锁分离，重建目录和重启网页服务不会清空摘要。
export function createSummaryService({
  cacheDir, getKey = () => '', readme = fetchPublicReadme, generate = generateDeepSeekSummary,
  extract = summarizeByExtraction, now = Date.now, reserveFor = () => 0,
}) {
  const pending = new Map();
  let blockedUntil = 0;

  async function build(project, id, background) {
    const { day: backgroundDay, isCurrent, details } = background ?? {};
    const { fullName } = project;
    const path = join(cacheDir, id + '.json');
    const saved = await readCached(path);
    const time = now();
    if (saved?.expiresAt > time && saved.pushedAt === project.pushedAt
        && (!backgroundDay || hasChinesePurpose(saved.summary) || saved.summary?.source === 'empty')) return saved.summary;
    let markdown;
    try { markdown = (await readme(project.fullName)) ?? ''; }
    catch (error) {
      details?.failed.push({ fullName, reason: 'readme_fetch' });
      if (!backgroundDay && saved?.summary) return saved.summary;
      throw error;
    }
    if (backgroundDay && localDay(new Date(now())) !== backgroundDay) return null;
    const hash = digest(markdown);
    const unchanged = saved?.hash === hash;
    let summary, ttl, generated;
    if (!markdown.trim()) {
      summary = { purpose: '', features: [], scenarios: [], excerpt: '', source: 'empty' };
      ttl = 6 * HOUR;
    } else if (unchanged && hasChinesePurpose(saved.summary) && ['deepseek', 'reviewed'].includes(saved.summary.source)) {
      summary = saved.summary;
    } else {
      if (time >= blockedUntil) {
        let requested = false;
        try {
          const apiKey = await getKey();
          // 读取 README 期间有发布时，交给新榜单重新判定，避免给已掉榜工程占额。
          if (backgroundDay && !await isCurrent()) return null;
          if (apiKey) {
            requested = true;
            const answer = await generate({
              fullName: project.fullName, markdown, cacheDir, apiKey,
              reserveSlots: backgroundDay ? 0 : await reserveFor(project, hasChinesePurpose(saved?.summary)),
              expectedDay: backgroundDay, now: () => new Date(now()),
            });
            if (answer != null && !hasChinesePurpose(answer)) {
              throw Object.assign(new Error('无效中文摘要'), { code: 'model_invalid' });
            }
            generated = answer;
          }
        } catch (error) {
          // 未取得名额时 generate 返回 null，只有实际生成抛错才计失败。
          const reason = modelFailureReason(error);
          if (requested) details?.failed.push({ fullName, reason });
          blockedUntil = time + ([401, 402, 403].includes(error?.status) ? HOUR : 60000);
          console.warn('DeepSeek 摘要暂不可用', reason);
        }
      }
      if (generated) summary = { ...generated, source: 'deepseek', excerpt: readmeExcerpt(markdown) };
      else if (backgroundDay) return null;
      else {
        summary = unchanged && saved.summary?.purpose ? saved.summary : await extract(markdown, project.name);
        // 预留名额或翻译失败时，不能用空结果覆盖已有中文，也不能把新文档标成已处理。
        if (!hasChinesePurpose(summary) && hasChinesePurpose(saved?.summary)) return saved.summary;
        const midnight = new Date(time);
        midnight.setHours(24, 0, 0, 0);
        ttl = Math.min(midnight.getTime() - time, summary.purpose ? 6 * HOUR : 10 * 60000);
      }
    }
    try {
      await mkdir(cacheDir, { recursive: true });
      const record = { fullName: project.fullName, pushedAt: project.pushedAt, hash, expiresAt: time + (ttl ?? 7 * 24 * HOUR), summary };
      if (summary.source === 'extract') {
        // 另一常驻进程可能已补齐同一文档，避免较晚完成的正文提取覆盖它。
        const latest = await readCached(path);
        if (latest?.hash === hash && hasChinesePurpose(latest.summary)
            && ['deepseek', 'reviewed'].includes(latest.summary.source)) return latest.summary;
      }
      const tmp = path + '.' + process.pid + '.tmp';
      await writeFile(tmp, JSON.stringify(record), 'utf8');
      await rename(tmp, path);
    } catch (error) {
      // 后台无法保存时暂停补齐，前台仍展示本次结果。
      if (backgroundDay) {
        details.failed.push({ fullName, reason: 'cache_write' });
        throw error;
      }
    }
    // 仅发起构建的一方记账。缓存命中、复用前台请求和写入失败都不能算生成成功。
    if (generated) details?.generated.push(fullName);
    if (summary.source === 'empty') details?.failed.push({ fullName, reason: 'readme_empty' });
    return summary;
  }

  function summaryFor(project, background) {
    const id = projectId(project);
    if (pending.has(id)) {
      const request = pending.get(id);
      // 后台未取得名额或模型不可用时，正在等待的页面仍能走原有的免费提取。
      return background ? request : request.then(result => result ?? summaryFor(project));
    }
    if (pending.size >= 6) throw new Error('摘要请求繁忙');
    const task = build(project, id, background).finally(() => pending.delete(id));
    pending.set(id, task);
    return task;
  }

  // 模型分类由同一常驻进程在重点摘要补齐后调用，按需摘要到来时让出后续名额。
  summaryFor.categoryKey = async () => {
    if (pending.size || now() < blockedUntil) return '';
    const key = await getKey();
    return pending.size || now() < blockedUntil ? '' : key;
  };

  // 单个后台请求与页面共享正在处理的工程、模型冷却时间和持久化缓存。
  summaryFor.backfill = async (day, loadDirectory, isCurrent = () => true, targets) => {
    const result = { day, skipped: 0, unavailable: 0 };
    const details = { generated: [], failed: [] };
    const background = { day, isCurrent, details };
    const stop = status => ({ ...result, status, generated: details.generated.length, failed: details.failed.length, details });
    const today = () => localDay(new Date(now())) === day;
    if (!today()) return stop('day-ended');
    let quota = await readDailyQuota(cacheDir, day);
    if (!quota.remaining) return stop('quota-used');
    if (now() < blockedUntil || !(await getKey())?.trim()) return stop('paused');
    let consecutiveErrors = 0, retry = false;
    for (const project of targets ?? prioritizedProjects(await loadDirectory(), now())) {
      if (!today()) return stop('day-ended');
      if (now() < blockedUntil || pending.size >= 5) return stop('paused');
      if (typeof project?.fullName !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(project.fullName)) { result.skipped++; continue; }
      const id = projectId(project);
      if (quota.attempted(project.fullName)) { result.skipped++; continue; }
      if (pending.has(id)) { retry = true; result.skipped++; continue; }
      const saved = await readCached(join(cacheDir, id + '.json'));
      // 只填缺口，不挤占已有中文摘要的刷新工作。新推送和七天复核仍由按需读取负责。
      if (hasChinesePurpose(saved?.summary)
          || (saved?.summary?.source === 'empty' && saved.expiresAt > now() && saved.pushedAt === project.pushedAt)) {
        result.skipped++;
        continue;
      }
      if (!today()) return stop('day-ended');
      if (!await isCurrent()) return stop('superseded');
      let summary;
      try {
        summary = await summaryFor(project, background);
        if (summary?.source !== 'deepseek') result.unavailable++;
        consecutiveErrors = 0;
      } catch (error) {
        result.unavailable++;
        retry = true;
        if (error?.code || ++consecutiveErrors >= 5) return stop('paused');
      }
      if (!today()) return stop('day-ended');
      if (!await isCurrent()) return stop('superseded');
      // 浏览者可能刚用掉最后一个名额，下一项开始前复查真实用量。
      quota = await readDailyQuota(cacheDir, day);
      if (!quota.remaining) return stop('quota-used');
      if (now() < blockedUntil || (summary === null && !quota.attempted(project.fullName))) return stop('paused');
    }
    return stop(retry ? 'paused' : 'complete');
  };
  return summaryFor;
}

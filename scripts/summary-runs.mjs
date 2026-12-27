import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { projectId } from './readme-service.mjs';

const STATE = 'backfill-state.json';
const statuses = new Set(['complete', 'paused', 'quota-used', 'day-ended', 'superseded']);
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const reasons = {
  readme_fetch: '读取 README 失败', readme_empty: '未找到 README 或文档为空',
  model_network: '连接 DeepSeek 失败', model_timeout: 'DeepSeek 请求超时',
  model_401: 'DeepSeek 身份验证失败（401）', model_402: 'DeepSeek 余额不足（402）',
  model_403: 'DeepSeek 拒绝访问（403）', model_429: 'DeepSeek 请求限流（429）',
  model_5xx: 'DeepSeek 服务异常（5xx）', model_http: 'DeepSeek 返回异常状态',
  model_invalid: 'DeepSeek 未返回有效的中文摘要', model_error: '调用 DeepSeek 失败',
  cache_write: '写入本机额度记录或摘要缓存失败',
};

// 只公开本轮的汇总数字。旧记录里的 unavailable 还包含未尝试的工程，不能直接算作失败。
function publicRun(event) {
  if (!statuses.has(event?.status) || typeof event.at !== 'string'
      || !Number.isFinite(Date.parse(event.at)) || count(event.generated) === null) return null;
  return {
    at: new Date(event.at).toISOString(), status: event.status, added: count(event.added),
    generated: event.generated, failed: count(event.failed) ?? (event.unavailable === 0 ? 0 : null),
  };
}

async function readState(cacheDir) {
  try {
    const saved = JSON.parse(await readFile(join(cacheDir, STATE), 'utf8'));
    if (publicRun(saved)) return saved;
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  return null;
}

// 只读日志末尾，忽略启动通知和未写完的行。历史补录可能比其前一行更早。
async function readLog(cacheDir, state) {
  const events = state ? [state] : [];
  let file;
  try {
    file = await open(join(cacheDir, 'backfill.jsonl'), 'r');
    const { size } = await file.stat();
    const bytes = Buffer.alloc(Math.min(size, 512 * 1024));
    const { bytesRead } = await file.read(bytes, 0, bytes.length, size - bytes.length);
    for (const line of bytes.toString('utf8', 0, bytesRead).split('\n').reverse()) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line);
        if (publicRun(event)) events.push(event);
      } catch { /* 损坏的一行不影响上一轮。 */ }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  } finally {
    await file?.close();
  }
  return events.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

async function previousRun(cacheDir) {
  return await readState(cacheDir) ?? (await readLog(cacheDir)).find(event => event.source !== 'recovered');
}

export async function readLastBackfill(cacheDir) {
  return publicRun(await previousRun(cacheDir));
}

function validName(name) {
  return typeof name === 'string' && /^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(name)
    && !name.split('/').some(part => part === '.' || part === '..');
}

// 原因只由受控代码翻译，不允许把异常、模型返回内容或私有日志字段传给浏览器。
function publicDetails(event, run) {
  const entries = key => {
    if (run[key] === 0) return [];
    const items = event.details?.[key];
    if (!Array.isArray(items) || items.length !== run[key]) return null;
    if (key !== 'failed') return items.every(validName) ? items : null;
    if (!items.every(item => validName(item?.fullName))) return null;
    return items.map(({ fullName, reason }) => ({
      fullName, reason: typeof reason === 'string' && Object.hasOwn(reasons, reason) ? reasons[reason] : '未记录具体原因',
    }));
  };
  return { added: entries('added'), generated: entries('generated'), failed: entries('failed') };
}

export async function readBackfillHistory(cacheDir, changesOnly = false) {
  const events = await readLog(cacheDir, await readState(cacheDir));
  const unique = new Map();
  for (const event of events) {
    const run = publicRun(event);
    if (unique.has(run.at) || (changesOnly && !run.added && !run.generated && !run.failed)) continue;
    if (event.source === 'recovered') run.recovered = true;
    unique.set(run.at, { ...run, details: publicDetails(event, run) });
    if (unique.size === 10) break;
  }
  return [...unique.values()];
}

// 名单与本轮结果一起原子发布。以缓存身份比较四个板块的并集，排名或板块变化不算新增。
export async function saveBackfillRun(cacheDir, projects, event, categoryReview = false) {
  const previous = await previousRun(cacheDir);
  const names = new Map(projects.map(project => [projectId(project), project.fullName]));
  const ids = [...names.keys()];
  const known = Array.isArray(previous?.ids) && previous.ids.every(id => /^[a-f0-9]{64}$/.test(id))
    ? new Set(previous.ids) : null;
  const samePublication = previous && event.publishedAt && event.publishedAt === previous.publishedAt
    && event.day === previous.day && event.at.slice(0, 10) === previous.at.slice(0, 10);
  // 旧版没保存名单时，仅在刚核对过同一版目录的情况下可以确定没有新增。
  const additions = known ? ids.filter(id => !known.has(id)).map(id => names.get(id)) : samePublication ? [] : null;
  const added = additions?.length ?? null;
  // Re-publishing the directory for category-only changes should not displace
  // the summary run that triggered the review.
  if (categoryReview && previous?.day === event.day && known?.size === ids.length && added === 0
      && !event.generated && !event.failed && ['complete', 'quota-used'].includes(event.status)) return null;
  if (samePublication && known?.size === ids.length && added === 0 && previous.status === 'complete'
      && event.status === 'complete' && !event.generated && !event.failed) {
    // 重启时的空检查不覆盖同一版榜单的实际补齐结果。
    return null;
  }
  const run = { ...event, added, details: { ...event.details, added: additions } };
  const path = join(cacheDir, STATE);
  const tmp = path + '.' + process.pid + '.tmp';
  await mkdir(cacheDir, { recursive: true });
  try {
    await writeFile(tmp, JSON.stringify({ ...run, ids }), 'utf8');
    await rename(tmp, path);
  } finally {
    await unlink(tmp).catch(() => {});
  }
  return run;
}

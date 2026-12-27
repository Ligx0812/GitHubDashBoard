import { readCoreQuota } from './sync-scheduled.mjs';

const PROBE_INTERVAL = 60_000;
const PROBE_TIMEOUT = 4_000;

// 只返回可公开的 core 字段。旧版采集记录没有额度上限或观测时刻，不能用当前时间补造。
function validQuota(value, time) {
  if (!value || (value.resource && value.resource !== 'core')) return null;
  const { remaining, limit = null, resetAt, observedAt } = value;
  if (!Number.isSafeInteger(remaining) || remaining < 0 || !(Date.parse(resetAt) > time)) return null;
  if (limit !== null && (!Number.isSafeInteger(limit) || limit < 1 || remaining > limit)) return null;
  return { remaining, limit, resetAt: new Date(resetAt).toISOString(),
    observedAt: Date.parse(observedAt) <= time ? new Date(observedAt).toISOString() : null };
}

// 每个服务进程创建一次。仅页面请求可触发探测，多个标签页等候同一次响应。
export function createDashboardQuota({ now = Date.now, readQuota, fetchImpl = fetch, env = process.env } = {}) {
  // 显式传入空值可避免缺少服务凭据时启动 gh 查询其他登录环境。
  const read = readQuota ?? (options => readCoreQuota({ ...options, token: env.GITHUB_TOKEN?.trim() || '' }));
  let last = null, pending = null, nextProbe = 0;
  const defer = until => { if (Number.isFinite(until)) nextProbe = Math.max(nextProbe, until); };

  async function probe() {
    const controller = new AbortController();
    let timer;
    const deadline = new Promise(resolve => {
      timer = setTimeout(() => { controller.abort(); resolve(null); }, PROBE_TIMEOUT);
    });
    try {
      const request = async (url, options) => {
        const response = await fetchImpl(url, { ...options, signal: controller.signal });
        if (!response.ok) {
          const retry = response.headers?.get('retry-after');
          if (retry) defer(/^\d+$/.test(retry) ? now() + Number(retry) * 1000 : Date.parse(retry));
          if (response.headers?.get('x-ratelimit-remaining') === '0') {
            defer(Number(response.headers.get('x-ratelimit-reset')) * 1000);
          }
        }
        return response;
      };
      const result = await Promise.race([read({ fetchImpl: request }), deadline]);
      const time = now();
      const quota = validQuota(result, time);
      if (!quota || quota.limit === null) return null;
      quota.observedAt = new Date(time).toISOString();
      if (quota.remaining === 0) defer(Date.parse(quota.resetAt));
      last = quota;
      return quota;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  return async function getQuota({ cached = null, retryAfter = null } = {}) {
    const time = now();
    defer(Date.parse(retryAfter));
    const saved = validQuota(cached, time);
    if (saved && (!last || Date.parse(last.resetAt) <= time
      || Date.parse(saved.observedAt) > (Date.parse(last.observedAt) || 0)
      || (saved.resetAt === last.resetAt && saved.remaining < last.remaining))) last = saved;

    if (env.GITHUB_PULSE_DASHBOARD_QUOTA !== '0') {
      if (!pending && time >= nextProbe) {
        nextProbe = time + PROBE_INTERVAL;
        pending = probe().finally(() => { pending = null; });
      }
      const live = pending && await pending;
      if (live && Date.parse(live.resetAt) > now()) return { ...live, source: 'live' };
    }
    return last && Date.parse(last.resetAt) > now() ? { ...last, source: 'cached' } : null;
  };
}

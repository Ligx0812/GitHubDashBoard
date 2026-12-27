// 每日更新按北京时间自然日统计，与增星榜的 UTC 统计日和概览的滚动 24 小时分开。
const DAY = 86400000;
const BEIJING = 8 * 3600000;
const DAYS = 7;
const dayIndex = time => Math.floor((time + BEIJING) / DAY);

export function pushDates(now = Date.now()) {
  const today = dayIndex(now);
  return Array.from({ length: DAYS }, (_, i) => new Date((today - i) * DAY).toISOString().slice(0, 10));
}

export function verifiedPushTime(project, value, now = Date.now()) {
  const fetched = Date.parse(project.fetchedAt);
  if (!Number.isFinite(fetched) || project.availability === 'unverified') return NaN;
  // 网络请求起点与 GitHub 时钟可能相差数秒，仍严格排除当前时刻之后的推送。
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return time <= now && time <= fetched + 60000 ? time : NaN;
}

function* observedPushes(project, now) {
  const history = Array.isArray(project.pushHistory) ? project.pushHistory : [];
  for (const value of [project.pushedAt, ...history]) {
    const time = verifiedPushTime(project, value, now);
    if (Number.isFinite(time)) yield time;
  }
}

// GitHub 元数据只提供最近一次推送。每个仓库、每个自然日保留已观测到的最晚时间。
export function collectPushHistory(rows, now = Date.now()) {
  const first = dayIndex(now) - DAYS + 1;
  const latest = new Map();
  for (const row of rows) {
    for (const time of observedPushes(row, now)) {
      const day = dayIndex(time);
      if (day >= first && time > (latest.get(day) ?? -Infinity)) latest.set(day, time);
    }
  }
  return [...latest.values()].sort((a, b) => b - a).map(time => new Date(time).toISOString());
}

export function selectDailyPushes(projects, date, now = Date.now()) {
  const start = Date.parse(date + 'T00:00:00+08:00');
  const end = start + DAY;
  const matches = [];
  for (const project of projects) {
    if (project.availability !== 'available') continue;
    let latest = -Infinity;
    for (const time of observedPushes(project, now)) {
      if (time >= start && time < end && time > latest) latest = time;
    }
    // 保留当前 pushedAt，避免用历史日期覆盖 README 缓存版本和维护时间。
    if (Number.isFinite(latest)) matches.push({ ...project, activityPushedAt: new Date(latest).toISOString() });
  }
  return matches.sort((a, b) => b.activityPushedAt.localeCompare(a.activityPushedAt) || a.fullName.localeCompare(b.fullName));
}

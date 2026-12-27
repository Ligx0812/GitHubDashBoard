import {
  SURGE_BOARDS, NEW_GROWTH_BOARDS, growthWindowEnd, selectSurgeProjects, selectNewProjectGrowth,
} from '../src/data/github-data.js';
import { selectBusinessProjects } from '../src/data/business-verticals.js';
import { isExcludedRepository } from '../src/data/repository-exclusions.js';

// 全目录覆盖率仍按所有可用仓库统计，补齐队列在此基础上只取指定看板。
export function eligibleProjects(directory) {
  const byName = new Map();
  for (const project of directory?.projects ?? []) {
    if (project?.availability !== 'available' || typeof project.fullName !== 'string' || !project.fullName || isExcludedRepository(project)) continue;
    const key = project.fullName.toLowerCase();
    if (!byName.has(key)) byName.set(key, project);
  }
  return [...byName.values()];
}

// 对完整目录排榜后再由调用方过滤已缓存摘要，避免已完成项让榜外仓库递补入榜。
export function summaryTargets(directory, now) {
  const projects = eligibleProjects(directory);
  const byName = new Map(projects.map(project => [project.fullName.toLowerCase(), project]));
  const windowEnd = directory?.windowEnd || growthWindowEnd({ projects });
  const generated = Date.parse(directory?.generatedAt || windowEnd);
  now ??= Number.isFinite(generated) ? generated : Date.now();
  const snapshot = { projects, now };
  const groups = { surge: new Set(), newGrowth: new Set(), ecommerce: new Set(), livecommerce: new Set() };
  const lists = [];
  if (windowEnd) {
    for (const board of SURGE_BOARDS) lists.push([groups.surge, selectSurgeProjects(snapshot, { ...board, windowEnd }).projects]);
    for (const board of NEW_GROWTH_BOARDS) lists.push([groups.newGrowth, selectNewProjectGrowth(snapshot, { ...board, windowEnd }).projects]);
  }

  // 与 /api/boards 业务观察保持相同排序，保留所有分页。没有历史日界时照常选取业务工程。
  const growth = p => windowEnd && p.activityWindowEnd === windowEnd && Number.isFinite(p.weekAdded) ? p.weekAdded : -1;
  const stars = p => Number.isFinite(p.stars) ? p.stars : -1;
  for (const id of ['ecommerce', 'livecommerce']) {
    const rows = selectBusinessProjects(projects, { business: id, now });
    rows.sort((a, b) => growth(b) - growth(a) || stars(b) - stars(a) || a.fullName.localeCompare(b.fullName));
    lists.push([groups[id], rows]);
  }

  // 按同一名次轮流取回目录原对象。板块内跨周期去重，补齐队列再跨板块去重。
  const ordered = new Set();
  const length = Math.max(...lists.map(([, rows]) => rows.length));
  for (let rank = 0; rank < length; rank++) {
    for (const [members, rows] of lists) {
      if (!rows[rank]) continue;
      const project = byName.get(rows[rank].fullName.toLowerCase());
      members.add(project);
      ordered.add(project);
    }
  }
  return {
    projects: [...ordered],
    groups: Object.fromEntries(Object.entries(groups).map(([key, members]) => [key, [...members]])),
  };
}

export function prioritizedProjects(directory, now) {
  return summaryTargets(directory, now).projects;
}

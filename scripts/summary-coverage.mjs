import fs from 'node:fs/promises';
import { join } from 'node:path';
import { hasChinesePurpose, projectId } from './readme-service.mjs';
import { eligibleProjects } from './summary-priority.mjs';

export function createSummaryCoverage(cacheDir, io = fs) {
  const names = new WeakMap();
  const pending = new Map();
  let records = new Map();
  let queue = Promise.resolve();

  // 看板复用同一批目录对象。身份未变时无需每次为整个目录重新计算缓存键。
  function fileName(project) {
    const known = names.get(project);
    const { fullName, createdAt } = project;
    if (known?.fullName === fullName && known.createdAt === createdAt) return known.name;
    const name = projectId(project) + '.json';
    names.set(project, { fullName, createdAt, name });
    return name;
  }

  async function inspect(name) {
    const path = join(cacheDir, name);
    try {
      // 服务以 rename 发布，文件大小和时间相同也可能已经换过文件。
      const info = await io.stat(path, { bigint: true });
      const stamp = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('/');
      const known = records.get(name);
      if (known?.stamp === stamp) return known;
      let summary;
      try { summary = JSON.parse(await io.readFile(path, 'utf8'))?.summary; }
      catch (error) { if (!(error instanceof SyntaxError)) throw error; }
      // 过期或有新推送的已有中文介绍仍可展示，按需复核不占后台补齐名额。
      return { stamp, covered: summary?.source !== 'empty' && hasChinesePurpose(summary) };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return null;
    }
  }

  async function scan(directory) {
    const projects = eligibleProjects(directory);
    const total = projects.length;
    let entries = [];
    try { if (total) entries = await io.readdir(cacheDir, { withFileTypes: true }); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const existing = new Set(entries.filter(entry => entry.isFile() && entry.name.endsWith('.json')).map(entry => entry.name));
    const files = existing.size ? projects.map(fileName).filter(name => existing.has(name)) : [];
    const remaining = files.values();
    const next = new Map();
    let covered = 0;
    async function worker() {
      for (const name of remaining) {
        const record = await inspect(name);
        if (record) next.set(name, record);
        if (record?.covered) covered++;
      }
    }
    await Promise.all(Array.from({ length: Math.min(files.length, 8) }, worker));
    records = next;
    return { counts: { total, covered, missing: total - covered }, records: next };
  }

  // 并发打开的页面共享一次扫描。切换到新目录时排队重算，避免两个版本相互覆盖。
  function sharedScan(directory) {
    const key = directory?.projects;
    if (pending.has(key)) return pending.get(key);
    const job = queue.then(() => scan(directory)).finally(() => pending.delete(key));
    pending.set(key, job);
    queue = job.catch(() => {});
    return job;
  }

  return async function coverage(directory) {
    const { counts, records: snapshot } = await sharedScan(directory);
    if (!directory?.groups) return counts;

    // 各板块已按仓库去重。用同一次并集扫描的结果分别计数，跨板块命中无需重读文件。
    const groups = {};
    for (const [key, members] of Object.entries(directory.groups)) {
      const total = members.length;
      let covered = 0;
      for (const project of members) {
        if (snapshot.get(fileName(project))?.covered) covered++;
      }
      groups[key] = { total, covered, missing: total - covered };
    }
    return { ...counts, groups };
  };
}

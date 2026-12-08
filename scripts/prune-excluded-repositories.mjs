// 从现有缓存中清除永久排除的工程；采集器自身的过滤仍然保留，
// 本脚本只负责把已经落盘的历史样本与状态一并清理干净。
// 用法：node scripts/prune-excluded-repositories.mjs --apply
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteJson } from './sync-github-data.mjs';
import { EXCLUDED_REPOSITORIES, isExcludedRepository } from '../src/data/repository-exclusions.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const apply = process.argv.includes('--apply');
const targets = ['github-snapshot.json', 'star-history.json', 'star-activity.json'].map(name => join(ROOT, 'src/data', name));
const read = async path => JSON.parse(await readFile(path, 'utf8'));

const snapshot = await read(targets[0]);
const projects = Array.isArray(snapshot.projects) ? snapshot.projects : [];
const removedProjects = projects.filter(isExcludedRepository);
snapshot.projects = projects.filter(project => !isExcludedRepository(project));
snapshot.discoveryQueue = (snapshot.discoveryQueue || []).filter(item => !isExcludedRepository(item));

const history = await read(targets[1]);
const removedHistory = Object.keys(history).filter(name => isExcludedRepository(name));
for (const name of removedHistory) delete history[name];

const activity = await read(targets[2]);
const removedActivity = Object.keys(activity.repositories || {}).filter(name => isExcludedRepository(name));
for (const name of removedActivity) delete activity.repositories[name];
for (const name of Object.keys(activity.status?.historyAttempts || {})) {
  if (isExcludedRepository(name)) delete activity.status.historyAttempts[name];
}
for (const name of Object.keys(activity.status?.historyUnavailable || {})) {
  if (isExcludedRepository(name)) delete activity.status.historyUnavailable[name];
}

const report = {
  apply,
  excluded: EXCLUDED_REPOSITORIES.map(item => item.fullName),
  snapshot: { removed: removedProjects.length, before: projects.length, after: snapshot.projects.length },
  history: { removed: removedHistory.length },
  activity: { repositoriesRemoved: removedActivity.length },
};
if (apply) {
  await atomicWriteJson(targets[1], history);
  await atomicWriteJson(targets[2], activity);
  await atomicWriteJson(targets[0], snapshot);
}
console.log(JSON.stringify(report, null, 2));

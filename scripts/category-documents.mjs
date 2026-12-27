import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { projectId } from './readme-service.mjs';

const CACHE = '.scratch/category-documents';
// Older caches can contain authenticated GitHub responses, even when the
// repository name and push time still match. Never promote them in place.
const PUBLIC_SOURCE = 'github-anonymous-v1';

function identifiable(project) {
  return typeof project?.fullName === 'string' && /^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(project.fullName)
    && !project.fullName.split('/').some(part => part === '.' || part === '..')
    && typeof project.createdAt === 'string' && project.createdAt
    && typeof project.pushedAt === 'string' && project.pushedAt;
}

function excerpt(markdown) {
  if (typeof markdown !== 'string') return null;
  const text = markdown.slice(0, 12000).replace(/[\uD800-\uDBFF]$/, '');
  return text.trim() ? text : null;
}

export async function readCategoryDocument(root, project) {
  if (!identifiable(project)) return null;
  try {
    const path = join(root, CACHE, projectId(project) + '.json');
    const entry = JSON.parse(await readFile(path, 'utf8'));
    if (entry?.source !== PUBLIC_SOURCE || entry.result !== 'found' || entry.fullName !== project.fullName
        || entry.createdAt !== project.createdAt || entry.pushedAt !== project.pushedAt
        || entry.githubId !== (project.githubId ?? null)) return null;
    return excerpt(entry.markdown);
  } catch { return null; }
}

export async function cacheCategoryDocument(root, project, markdown) {
  const text = excerpt(markdown);
  if (!text || !identifiable(project)) return;
  let temporary;
  try {
    const { fullName, createdAt, pushedAt, githubId = null } = project;
    const folder = join(root, CACHE);
    const path = join(folder, projectId(project) + '.json');
    await mkdir(folder, { recursive: true });
    temporary = path + '.' + randomUUID() + '.tmp';
    await writeFile(temporary, JSON.stringify({ fullName, createdAt, pushedAt, githubId,
      source: PUBLIC_SOURCE, result: 'found', markdown: text }), { flag: 'wx' });
    await rename(temporary, path);
  } catch {
    if (temporary) await unlink(temporary).catch(() => {});
  }
}

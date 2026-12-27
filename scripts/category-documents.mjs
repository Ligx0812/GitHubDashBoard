import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { projectId } from './readme-service.mjs';

const CACHE = '.scratch/category-documents';
const REVIEW = '.scratch/category-review/readmes';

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
  const filename = projectId(project) + '.json';
  // The original review kept creation and push timestamps but no GitHub ID.
  for (const folder of [CACHE, REVIEW]) {
    try {
      const entry = JSON.parse(await readFile(join(root, folder, filename), 'utf8'));
      if (entry?.result !== 'found' || entry.fullName !== project.fullName
          || entry.createdAt !== project.createdAt || entry.pushedAt !== project.pushedAt) continue;
      if ((folder === CACHE || entry.githubId != null) && entry.githubId !== (project.githubId ?? null)) return null;
      const text = excerpt(entry.markdown);
      if (text) return text;
    } catch { /* Missing or damaged input is a cache miss. */ }
  }
  return null;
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
    await writeFile(temporary, JSON.stringify({ fullName, createdAt, pushedAt, githubId, result: 'found', markdown: text }), { flag: 'wx' });
    await rename(temporary, path);
  } catch {
    if (temporary) await unlink(temporary).catch(() => {});
  }
}

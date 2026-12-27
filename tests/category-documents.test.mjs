import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cacheCategoryDocument, readCategoryDocument } from '../scripts/category-documents.mjs';
import { fillReadmeCategories, runReadmeBackfill } from '../scripts/backfill-readme-categories.mjs';
import { projectId } from '../scripts/readme-service.mjs';
import { DATA_FILES, SNAPSHOT_FILE } from '../src/data/pulse-store.mjs';

const now = () => Date.parse('2026-12-27T08:00:00Z');
const project = {
  fullName: 'Example/Aurora', name: 'Aurora', githubId: 101, availability: 'available',
  createdAt: '2026-01-01T00:00:00Z', pushedAt: '2026-12-26T12:00:00Z', fetchedAt: '2026-12-27T07:00:00Z',
};
const unclear = 'Welcome to my project.';
async function temporaryRoot(t) {
  const root = await mkdtemp(join(tmpdir(), 'category-documents-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('即使仓库身份和推送时间相同，也不从两个旧缓存读取未经匿名验证的正文', async t => {
  const root = await temporaryRoot(t);
  const folder = join(root, '.scratch/category-review/readmes');
  const path = join(folder, projectId(project) + '.json');
  const { fullName, createdAt, pushedAt } = project;
  const saved = { fullName, createdAt, pushedAt, result: 'found', markdown: '中'.repeat(13000) };
  assert.equal(await readCategoryDocument(root, project), null);
  await mkdir(folder, { recursive: true });
  for (const fields of [{ fullName: 'demo/different' }, { createdAt: pushedAt }, { pushedAt: createdAt },
    { result: '503' }, { markdown: '  ' }, { markdown: 1 }]) {
    await writeFile(path, JSON.stringify({ ...saved, ...fields }));
    assert.equal(await readCategoryDocument(root, project), null);
  }
  await writeFile(path, '{');
  assert.equal(await readCategoryDocument(root, project), null);
  await writeFile(path, JSON.stringify(saved));
  assert.equal(await readCategoryDocument(root, project), null);
  const old = join(root, '.scratch/category-documents');
  await mkdir(old, { recursive: true });
  await writeFile(join(old, projectId(project) + '.json'), JSON.stringify({ ...saved, githubId: project.githubId }));
  assert.equal(await readCategoryDocument(root, project), null);
  await cacheCategoryDocument(root, project, '公开文档');
  assert.equal(await readCategoryDocument(root, project), '公开文档');
});

test('新缓存只保存必要字段和有限正文，推送变化、仓库重建或换 ID 后失效', async t => {
  const root = await temporaryRoot(t);
  const markdown = '甲'.repeat(11999) + '🌙末尾';
  await cacheCategoryDocument(root, { ...project, description: 'unused' }, markdown);
  const path = join(root, '.scratch/category-documents', projectId(project) + '.json');
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(saved.markdown, '甲'.repeat(11999));
  assert.equal(saved.description, undefined);
  assert.equal(await readCategoryDocument(root, project), saved.markdown);
  for (const changed of [{ pushedAt: project.createdAt }, { createdAt: project.pushedAt }, { githubId: 102 }]) {
    assert.equal(await readCategoryDocument(root, { ...project, ...changed }), null);
  }
  await cacheCategoryDocument(root, project, unclear);
  assert.equal(await readCategoryDocument(root, project), unclear);
  assert.deepEqual(await readdir(join(root, '.scratch/category-documents')), [projectId(project) + '.json']);
});

test('无正文、无可靠身份和异常路径均不写入，缓存故障按未命中处理', async t => {
  const root = await temporaryRoot(t);
  for (const value of [null, '  \n', {}, 32]) await cacheCategoryDocument(root, project, value);
  for (const invalid of [null, { ...project, fullName: '../other' }, { ...project, createdAt: null }, { ...project, pushedAt: null }]) {
    await cacheCategoryDocument(root, invalid, unclear);
    assert.equal(await readCategoryDocument(root, invalid), null);
  }
  assert.deepEqual(await readdir(root), []);
  await writeFile(join(root, '.scratch'), 'blocked');
  await cacheCategoryDocument(root, project, unclear);
  assert.equal(await readCategoryDocument(root, project), null);
});

test('规则只为依据不足的工程留存正文，写入异常不影响结果、重试安排和进度', async () => {
  const projects = ['A', 'B', 'C', 'D'].map((suffix, i) =>
    ({ ...project, fullName: project.fullName + suffix, githubId: 101 + i }));
  const calls = [], items = [];
  const report = await fillReadmeCategories({ projects }, {
    now, pauseMs: 0,
    readme(_, row) {
      if (row.githubId === 104) throw new Error('failed');
      return [unclear, 'A 2D game engine for building multiplayer games.', ''][row.githubId - 101];
    },
    async cacheDocument(row, text) { calls.push([row.fullName, text]); throw new Error('read-only'); },
    onProgress(_, item) { if (item) items.push(item); },
  });
  assert.deepEqual(calls, [[projects[0].fullName, unclear]]);
  assert.deepEqual([report.unclear, report.classified, report.missing, report.failed], [1, 1, 1, 1]);
  assert.equal(items[0].retryAt, '2027-01-10T08:00:00.000Z');
  assert.ok(!JSON.stringify({ projects, items, report }).includes(unclear));
});

test('真实规则入口使用传入的临时根目录，快照和分类历史都不含正文', async t => {
  const root = await temporaryRoot(t);
  const data = join(root, 'src/data');
  await mkdir(data, { recursive: true });
  for (const file of DATA_FILES) {
    await writeFile(join(data, file), file === SNAPSHOT_FILE ? JSON.stringify({ projects: [project] }) : '{}');
  }
  const report = await runReadmeBackfill({ root, now, readme: () => unclear });
  assert.equal(report.unclear, 1);
  assert.equal(await readCategoryDocument(root, project), unclear);
  for (const file of [SNAPSHOT_FILE, 'readme-category-runs.json']) {
    assert.ok(!(await readFile(join(data, file), 'utf8')).includes(unclear));
  }
});

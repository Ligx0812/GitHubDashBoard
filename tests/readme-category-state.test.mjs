import test from 'node:test';
import assert from 'node:assert/strict';
import { assembleSnapshot, CATEGORY_VERSION, README_CATEGORY_VERSION } from '../src/data/github-data.js';
import { precomputeDashboard } from '../src/data/precompute.mjs';

const now = Date.parse('2026-12-27T12:00:00.000Z');
const identity = {
  githubId: 123, createdAt: '2026-03-01T00:00:00.000Z', pushedAt: '2026-12-25T00:00:00.000Z',
};
const raw = {
  ...identity, fullName: 'demo/aurora', name: 'aurora', description: '', topics: [],
  fetchedAt: '2026-12-27T08:00:00.000Z', stars: 123,
  category: 'uncategorized', categoryVersion: CATEGORY_VERSION, categoryTags: [],
  readmeCategory: {
    ...identity, category: 'gaming', tags: ['media'], version: README_CATEGORY_VERSION,
    status: 'classified', checkedAt: '2026-12-27T09:00:00.000Z',
  },
};
const assemble = project => assembleSnapshot([project], { now }).projects[0];

test('README 分类、辅助标签及依据经快照、预计算目录和离线再装配后保留', () => {
  const snapshot = assembleSnapshot([raw], { now });
  const { directory } = precomputeDashboard({ snapshot }, { now, includeDirectory: true });
  const [offline] = JSON.parse(JSON.stringify(directory)).projects;
  for (const project of [snapshot.projects[0], offline, assemble(offline)]) {
    assert.equal(project.category, 'gaming');
    assert.equal(project.categorySource, 'readme');
    assert.deepEqual(project.categoryTags, ['media']);
    assert.deepEqual(project.categoryTagLabels, ['影音与媒体']);
    assert.deepEqual(project.readmeCategory, raw.readmeCategory);
  }
});

test('旧规则的主类和辅助标签不会混入当前 README 分类', () => {
  const project = assemble({ ...raw, categoryVersion: CATEGORY_VERSION - 1, category: 'ai', categoryTags: ['web'] });
  assert.equal(project.category, 'gaming');
  assert.deepEqual(project.categoryTags, ['media']);
});

test('元数据规则有结论时优先于 README，人工指定优先于两者', () => {
  const current = assemble({ ...raw, category: 'web', categoryTags: undefined });
  assert.equal(current.category, 'web');
  assert.equal(current.categorySource, 'rule');
  const rule = assemble({ ...assemble(raw), description: 'Postgres rewritten in Rust', topics: ['database', 'postgresql'] });
  assert.equal(rule.category, 'data');
  assert.equal(rule.categorySource, 'rule');
  assert.ok(!rule.categoryTags.includes('media'));
  for (const project of [raw, rule]) {
    const manual = assemble({ ...project, categoryOverride: 'developer-tools' });
    assert.equal(manual.category, 'developer-tools');
    assert.equal(manual.categorySource, 'override');
    assert.ok(!manual.categoryTags.includes('media'));
  }
});

for (const [reason, change] of [
  ['同名仓库更换 GitHub ID', { githubId: 456 }],
  ['仓库创建时间变化', { createdAt: '2026-03-02T00:00:00.000Z' }],
  ['工程有新推送', { pushedAt: '2026-12-27T10:00:00.000Z' }],
  ['README 分类版本过期', { readmeCategory: { ...raw.readmeCategory, version: README_CATEGORY_VERSION - 1 } }],
]) {
  test(`${reason}时原始数据和已装配工程均不复用旧 README 分类`, () => {
    for (const project of [raw, assemble(raw)]) {
      const updated = assemble({ ...project, ...change });
      assert.equal(updated.category, 'uncategorized');
      assert.notEqual(updated.categorySource, 'readme');
      assert.deepEqual(updated.categoryTags, []);
    }
  });
}

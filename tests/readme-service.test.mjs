import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSummaryService } from '../scripts/readme-service.mjs';
import { summarizeByExtraction } from '../src/data/project-summary.js';

const project = { fullName: 'test/demo', name: 'demo', createdAt: '2026-12-01', pushedAt: '2026-12-02' };
const summary = { purpose: '从 Markdown 创建手册。', features: ['生成目录'], scenarios: ['发布文档'] };

async function temporaryCache(t) {
  const dir = await mkdtemp(join(tmpdir(), 'pulse-summary-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('同一工程并发、重启、推送但文档未变时均不重复生成，不同身份不复用摘要', async t => {
  let reads = 0, generated = 0, markdown = 'This utility generates a searchable manual from Markdown.';
  const options = {
    cacheDir: await temporaryCache(t), getKey: () => 'test-only',
    readme: async () => { reads++; return markdown; },
    generate: async () => { generated++; return summary; },
  };
  const first = createSummaryService(options);
  const batch = await Promise.all([first(project), first(project), first(project)]);
  assert.ok(batch.every(value => value.source === 'deepseek' && value.purpose === summary.purpose));
  const second = createSummaryService(options);
  assert.deepEqual(await second(project), batch[0]);
  assert.equal(reads, 1);
  await second({ ...project, pushedAt: '2026-12-03' });
  assert.equal(reads, 2);
  assert.equal(generated, 1);
  markdown += ' Full-text search is available.';
  await second({ ...project, pushedAt: '2026-12-04' });
  await second({ ...project, createdAt: '2026-12-05' });
  assert.equal(generated, 3);
});

test('额度耗尽时保留中文提取，次日自动升级，网络中断保留旧摘要', async t => {
  let now = new Date(2026, 11, 27, 23, 55);
  let available = false, offline = false;
  const service = createSummaryService({
    cacheDir: await temporaryCache(t), getKey: () => 'test-only', now: () => now.getTime(),
    readme: async () => {
      if (offline) throw new Error('offline');
      return '这是一个文档整理工具。支持生成目录。适合制作使用手册。';
    },
    generate: async () => available ? summary : null,
  });
  const result = await service(project);
  assert.equal(result.source, 'extract');
  assert.deepEqual(result.features, ['支持生成目录。']);
  available = true;
  now = new Date(2026, 11, 28, 0, 1);
  assert.equal((await service(project)).source, 'deepseek');
  offline = true;
  assert.equal((await service({ ...project, pushedAt: '2026-12-28' })).purpose, summary.purpose);
});

test('预留额度时新文档提取不到中文，保留已有摘要，名额可用后复核新文档', async t => {
  let markdown = 'An offline manual.', reserved = 0;
  const service = createSummaryService({
    cacheDir: await temporaryCache(t), getKey: () => 'test-only', readme: async () => markdown,
    reserveFor: () => reserved, extract: async () => ({ source: 'extract', purpose: '' }),
    generate: async ({ reserveSlots }) => reserveSlots ? null : { ...summary, purpose: markdown === 'Updated manual.' ? '整理新版手册。' : summary.purpose },
  });
  const first = await service(project);
  const update = { ...project, pushedAt: '2026-12-27' };
  markdown = 'Updated manual.';
  reserved = 100;
  assert.deepEqual(await service(update), first);
  reserved = 0;
  assert.equal((await service(update)).purpose, '整理新版手册。');
});

test('无 README 不调用模型，认证出错后暂时停用模型并继续提供提取摘要', async t => {
  let attempts = 0;
  const service = createSummaryService({
    cacheDir: await temporaryCache(t), getKey: () => 'test-only',
    readme: async name => name === project.fullName ? '' : '这是一个文档整理工具。',
    generate: async () => { attempts++; throw Object.assign(new Error('offline'), { status: 401 }); },
  });
  assert.equal((await service(project)).source, 'empty');
  assert.equal(attempts, 0);
  for (const fullName of ['account/a', 'account/b']) assert.equal((await service({ ...project, fullName })).source, 'extract');
  assert.equal(attempts, 1);
});

test('非中文短句一次翻译，结果按编号归位，翻译失败保留原有中文', async () => {
  const input = 'A reader for financial reports. It supports full text search.\n\n## 适用场景\n- 团队内部查阅';
  const translated = await summarizeByExtraction(input, 'reader', async text => {
    assert.ok(!text.includes('团队内部'));
    return '[1] 支持全文检索\n[0] 财报阅读器';
  });
  assert.equal(translated.purpose, '财报阅读器');
  assert.deepEqual(translated.features, ['支持全文检索']);
  assert.deepEqual(translated.scenarios, ['团队内部查阅']);
  const fallback = await summarizeByExtraction(input, 'reader', async () => { throw new Error('offline'); });
  assert.equal(fallback.purpose, '');
  assert.deepEqual(fallback.scenarios, ['团队内部查阅']);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CATEGORY_VERSION, assembleSnapshot, classifyRepository, selectProjects,
} from '../src/data/github-data.js';

// 摘取公开项目的用途和关键主题，不依赖本机目录、外部请求或特定的规则分值。
const examples = [
  ['gaming', 'phoboslab/high_impact', 'A 2D game engine written in C'],
  ['gaming', 'noahdunnagan/mcopt', 'A Minecraft mod with a native Metal renderer', ['minecraft-mod']],
  ['systems', 'nvdriver/nvdriver', 'Rust Linux kernel driver for NVIDIA GPUs', ['gpu-driver', 'linux-kernel']],
  ['systems', 'demo/board', 'ESP32 微控制器固件', ['embedded', 'firmware', 'esp32']],
  ['media', 'bjarneo/cliamp', 'Terminal music player inspired by Winamp', ['music-player', 'cli']],
  ['finance', 'BYTEX-TRADE/bytex', 'Algorithmic trading engine for .NET', ['algorithmic-trading', 'backtesting']],
  ['finance', 'demo/market', '面向投研团队的量化交易与策略回测平台'],
  ['data', 'malisper/pgrust', 'Postgres rewritten in Rust',
    ['ai-assisted-development', 'database', 'postgres', 'postgresql', 'rust']],
  ['data', 'demo/TurboQuant', 'A vector index written in Rust', ['quant', 'quantization', 'faiss']],
  ['ai', 'demo/assistant', 'Open-source agent operating system', ['agent-framework', 'operating-system']],
  ['productivity', 'ZenNotes/zennotes', 'Local Markdown notes with Vim motions and MCP integration.',
    ['local-first', 'markdown', 'mcp', 'notes', 'vim']],
  ['knowledge', 'Lordog/dive-into-llms', '《动手学大模型 Dive into LLMs》系列编程实践教程'],
  ['ai', 'magenta/magenta-realtime', 'An open-weights live music model', ['jax', 'machine-learning', 'music']],
  ['ai', 'facebookresearch/vjepa2', 'PyTorch code and models for self-supervised learning from video.'],
  ['creative', 'meta/astryx', 'An open source design system that is fully customizable and agent ready'],
  ['developer-tools', 'kirodotdev/Kiro', 'An agentic IDE for software development', ['ai', 'ide']],
];

for (const [expected, fullName, description, topics = []] of examples) {
  test(`按主要用途将 ${fullName} 归入 ${expected}`, () => {
    const name = fullName.split('/')[1];
    assert.equal(classifyRepository({ fullName, name, description, topics }), expected);
  });
}

test('驼峰仓库名可以提供有效领域短语，单词内部的 ai 不算证据', () => {
  assert.equal(classifyRepository({ fullName: 'demo/MusicPlayer', name: 'MusicPlayer' }), 'media');
  assert.equal(classifyRepository({ fullName: 'demo/chair', name: 'chair' }), 'uncategorized');
});

test('只有组织名、编程语言或通用描述时保留未分类', () => {
  for (const project of [
    { fullName: 'openai/aurora', name: 'aurora' },
    { fullName: 'demo/aurora', language: 'Swift' },
    { fullName: 'demo/aurora', language: 'HTML' },
    { fullName: 'demo/aurora', description: 'Works on Windows, Linux and macOS' },
    { name: 'aurora', description: 'My personal project', topics: ['demo', 'example'] },
  ]) assert.equal(classifyRepository(project), 'uncategorized', JSON.stringify(project));
});

test('重新装配时迁移 v2 主类和标签，人工指定的分类优先', () => {
  const legacy = {
    name: 'arcade', description: 'A 2D game engine', topics: ['game-engine'],
    category: 'ai', categoryVersion: 2, categoryTags: ['mobile'],
    createdAt: '2026-06-01T00:00:00Z', fetchedAt: '2026-12-01T00:00:00Z', stars: 123,
  };
  const snapshot = assembleSnapshot([
    { ...legacy, fullName: 'auto/arcade' },
    { ...legacy, fullName: 'manual/arcade', categoryOverride: 'developer-tools' },
  ], { now: Date.parse('2026-12-02T00:00:00Z') });
  assert.ok(CATEGORY_VERSION > 2);
  const [updated] = selectProjects(snapshot, { category: 'gaming' });
  assert.equal(updated?.fullName, 'auto/arcade');
  assert.equal(updated.categoryLabel, '游戏与模组');
  assert.equal(updated.categoryVersion, CATEGORY_VERSION);
  assert.ok(!updated.categoryTags.includes('mobile'));
  const manual = snapshot.projects.find(row => row.fullName === 'manual/arcade');
  assert.equal(manual.category, 'developer-tools');
  assert.equal(manual.categorySource, 'override');
});

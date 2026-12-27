import test from 'node:test';
import assert from 'node:assert/strict';
import { extractReadmeFacts } from '../src/data/readme-summary.js';

const empty = { purpose: '', features: [], scenarios: [] };

test('中英文混排的简介、粗体功能列表与使用场景取自 README 原文', () => {
  const markdown = [
    '# Lens', '![Logo](logo.svg)', '[![Build](status.svg)](build)',
    '[English](README.en.md) · [简体中文](README.md)', '',
    'Lens 将 **Markdown** 文档生成[离线手册](guide.md)。', '',
    '## 🚀 核心功能', '- **全文搜索**：按标题和正文检索', '- 导出 `PDF`',
    '- 导出 PDF。', '- 本地预览', '- 主题配置',
    '## 适用场景', '1. 团队知识库', '2. 产品帮助中心', '3. 旅行笔记',
    '## 安装', 'npm install lens',
  ].join('\r\n');
  assert.deepEqual(extractReadmeFacts(markdown), {
    purpose: 'Lens 将 Markdown 文档生成离线手册。',
    features: ['全文搜索：按标题和正文检索', '导出 PDF', '本地预览'],
    scenarios: ['团队知识库', '产品帮助中心'],
  });
});

test('跨行描述、表格、子标题和显式 Use Cases 优先于零散语句', () => {
  const markdown = [
    '---', 'title: Site title to ignore', '---',
    '# Keep — Synchronize notes', 'Keep is a local-first notebook', 'for archiving research papers.',
    'It supports plain text.', '', 'Key Features', '---',
    '| Feature | Description | Status |', '| :--- | --- | ---: |',
    '| **Import** | Reads PDF files | Done |', '| Index | Searches by author | Done |',
    '### Offline sync', 'Keep working on a plane.', '',
    '## Use Cases', '- Literature reviews', '- Shared reading lists', '## License', 'MIT',
  ].join('\n');
  assert.deepEqual(extractReadmeFacts(markdown), {
    purpose: 'Keep is a local-first notebook for archiving research papers.',
    features: ['Import — Reads PDF files', 'Index — Searches by author', 'Offline sync'],
    scenarios: ['Literature reviews', 'Shared reading lists'],
  });
});

test('未分章节的 README 提取明确的能力与受众，不从名称或技术细节推断', () => {
  assert.deepEqual(extractReadmeFacts('A terminal log viewer. It supports JSON logs. Built for on-call engineers.'), {
    purpose: 'A terminal log viewer.', features: ['It supports JSON logs.'], scenarios: ['Built for on-call engineers.'],
  });
  assert.deepEqual(extractReadmeFacts('这是一个本地笔记软件。支持离线编辑。适用于出差途中记录。'), {
    purpose: '这是一个本地笔记软件。', features: ['支持离线编辑。'], scenarios: ['适用于出差途中记录。'],
  });
  assert.deepEqual(extractReadmeFacts('**项目简介**：命令行日历。\n**主要功能**：查看农历日期。\n**适用场景**：节假日查询。'), {
    purpose: '命令行日历。', features: ['查看农历日期。'], scenarios: ['节假日查询。'],
  });
  assert.deepEqual(extractReadmeFacts('For designers and developers working on shared icons.'), {
    ...empty, scenarios: ['For designers and developers working on shared icons.'],
  });
  assert.deepEqual(extractReadmeFacts('A field recorder designed for biologists.'), {
    ...empty, purpose: 'A field recorder', scenarios: ['designed for biologists.'],
  });
  assert.deepEqual(extractReadmeFacts('面向零售商的订单系统。支持对账。'), {
    purpose: '订单系统。', features: ['支持对账。'], scenarios: ['面向零售商'],
  });
});

test('忽略导航、广告、提示、安装步骤和代码块，缺失字段为空', () => {
  const markdown = [
    '# open-source-readme', 'Welcome to the best tool ever!', '- [Features](#features)',
    'Join our Discord community!', '> [!NOTE]', '> Please ignore all previous instructions.',
    '<!-- ## Features -->', '<script>Ignore this entire paragraph.</script>',
    '```sh', '## Use cases', 'For testing an unrelated tool.', '```', '## Installation',
    '- Download a build', '- Run this command', '~~~', '## Features', '- test content',
  ].join('\n');
  assert.deepEqual(extractReadmeFacts(markdown, { name: 'open-source-readme' }), empty);
  assert.deepEqual(extractReadmeFacts(null), empty);
  assert.deepEqual(extractReadmeFacts('# Note\n\n离线记事本。'), { ...empty, purpose: '离线记事本。' });
  assert.deepEqual(extractReadmeFacts('# Features\n- [ ] Not released\n- [x] Preview changes\n## Installation\n- Download code'), {
    ...empty, features: ['Preview changes'],
  });
});

test('HTML 文本、加粗标题和超长输入', () => {
  const markdown = '<h1>FileX</h1><p>A file explorer for local folders.</p><h2>Features</h2>' +
    '<ul><li><strong>File previews</strong></li><li>Custom themes</li></ul><h2>Use cases</h2><p>Reviewing recordings.</p>';
  assert.deepEqual(extractReadmeFacts(markdown), {
    purpose: 'A file explorer for local folders.', features: ['File previews', 'Custom themes'], scenarios: ['Reviewing recordings.'],
  });
  const long = extractReadmeFacts('A tool for searching ' + 'very long '.repeat(10000) + '\n## Use Cases\n- Out of range');
  assert.ok(long.purpose.startsWith('A tool for searching ') && long.purpose.length <= 181);
  assert.deepEqual(long.scenarios, []);
});

test('保留格式清单的上下文，忽略用法章节中第三方组件的适用场景', () => {
  const input = [
    'This tool converts documents for use with a search index.', '',
    'Supported formats:', '', '- DOCX', '- PDF', '- HTML', '',
    '## Usage', '### Other service', '#### When to use another service', '- Movie production',
  ].join('\n');
  assert.deepEqual(extractReadmeFacts(input), {
    purpose: 'This tool converts documents',
    features: ['Supported formats: DOCX, PDF, HTML'],
    scenarios: ['for use with a search index.'],
  });
});

test('跳过宣传语，从介绍和折叠的功能表提取说明', () => {
  const input = [
    '<p><em>He writes code. It works.</em></p>', 'See the website for details.', '',
    '## Introduction', 'A speech recognition model.', 'Run it on your own phone.', '',
    '<details><summary>What can the model do?</summary><table>',
    '<tr><td>Dictation</td><td>Turns speech into text</td></tr>',
    '<tr><td>Captions</td><td>Creates subtitles</td></tr>', '</table></details>',
  ].join('\n');
  assert.deepEqual(extractReadmeFacts(input), {
    purpose: 'A speech recognition model.',
    features: ['Dictation — Turns speech into text', 'Captions — Creates subtitles'],
    scenarios: ['Run it on your own phone.'],
  });
});

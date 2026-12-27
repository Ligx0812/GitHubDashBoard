import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyReadme } from '../scripts/classify-readme.mjs';
import { fetchPublicReadme } from '../src/data/github-data.js';
import { createReadmeReader } from '../scripts/backfill-readme-categories.mjs';

test('README 优先识别主要用途，排除导航、徽章、安装步骤和否定表述', () => {
  const intro = '# Example\nWebsite · Examples · Discord\n\nA music player for your local collection.';
  assert.equal(classifyReadme(intro + '\n## Installation\nInstall using the Docker container.')?.category, 'media');
  assert.equal(classifyReadme('This project hosts git repositories with no database.')?.category, 'developer-tools');
  assert.equal(classifyReadme('该工具提供一键系统重装与固件管理。')?.category, 'systems');
  assert.equal(classifyReadme('## Features\n- Real time multiplayer games with friends')?.category, 'gaming');
  assert.equal(classifyReadme('Research preview.\n\n## Overview\nA dependently-typed programming language for verifying programs.')?.category, 'developer-tools');
  assert.equal(classifyReadme('![AI](https://example.com/img)\n\nWebsite · Examples · Discord\n\n## Installation\nDocker database\n\n## License\nFree music player'), null);
  assert.equal(classifyReadme('# Example\n\n~~~bash\nrun ai agent\n~~~\n\n<!-- music player -->'), null);
  assert.equal(classifyReadme('A new project that works on Windows'), null);
});

test('分类读取只使用匿名公开文件，默认分支不可用时尝试常见分支，找不到文件不占 REST 配额', async () => {
  const requests = [];
  const read = (status) => fetchPublicReadme('demo/sample', { rawOnly: true, fetchImpl: async (url, options) => {
    requests.push(url);
    assert.equal(options.headers.Authorization, undefined);
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    return new Response('readme', { status: status.shift() });
  } });
  assert.equal(await read([503, 404, 200]), 'readme');
  assert.deepEqual(requests, ['HEAD', 'main', 'master'].map(ref => 'https://raw.githubusercontent.com/demo/sample/' + ref + '/README.md'));
  assert.equal(await read([404]), '');
  await assert.rejects(read([429]), { deferred: true, status: 429 });
  assert.equal(requests.length, 5);
  await assert.rejects(fetchPublicReadme('../invalid', { rawOnly: true, fetchImpl: () => assert.fail() }), /无效/);
});

test('即使配置了令牌，首选 README 和额度检查也只用匿名通道并保留余量', async () => {
  const calls = [];
  const reader = createReadmeReader({
    token: 'fixture', now: () => 1000,
    fetchImpl: async (url, options) => {
      const { hostname, pathname } = new URL(url);
      calls.push({ url: hostname + pathname, auth: options.headers.Authorization,
        credentials: options.credentials, redirect: options.redirect });
      if (hostname === 'raw.githubusercontent.com') {
        assert.equal(options.headers.Authorization, undefined);
        return new Response(null, { status: 404 });
      }
      assert.equal(hostname, 'api.github.com');
      assert.equal(options.headers.Authorization, undefined);
      assert.equal(options.redirect, 'error');
      if (pathname === '/rate_limit') return Response.json({ resources: { core: { limit: 60, remaining: 10, reset: 120 } } });
      return new Response('the preferred document', { headers: { 'x-ratelimit-remaining': '5' } });
    },
  });
  assert.equal(await reader('demo/example'), 'the preferred document');
  assert.equal(await reader('demo/other'), '');
  assert.ok(calls.every(c => !c.auth && c.credentials === 'omit' && c.redirect === 'error'));
  assert.deepEqual(calls.map(c => c.url).filter(url => url.startsWith('api.')),
    ['api.github.com/rate_limit', 'api.github.com/repos/demo/example/readme']);
});

test('匿名额度不可确认、已到保留量或已过期时不补查首选文档', async () => {
  for (const core of [null, { limit: 60, remaining: 5, reset: 120 }, { limit: 60, remaining: 60, reset: 1 }]) {
    const calls = [];
    const read = createReadmeReader({ now: () => 2000, fetchImpl: async url => {
      calls.push(url);
      return url.endsWith('/rate_limit') ? Response.json({ resources: { core } }) : new Response(null, { status: 404 });
    } });
    assert.equal(await read('demo/one'), '');
    assert.equal(calls.length, 2);
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DATA_FILES, ACTIVITY_FILE, HISTORY_FILE, SNAPSHOT_FILE } from '../src/data/pulse-store.mjs';
import { DERIVED_FILES, MANIFEST_FILE, buildManifest, readManifest, verifyManifest, writeManifest } from '../scripts/manifest.mjs';

const CLI = fileURLToPath(new URL('../scripts/manifest.mjs', import.meta.url));
const DATASETS = {
  [SNAPSHOT_FILE]: { schemaVersion: 1, fetchedAt: '2026-12-10T00:00:00.000Z', projects: [] },
  [HISTORY_FILE]: { 'owner/a': { '2026-12-10': 10 } },
  [ACTIVITY_FILE]: { schemaVersion: 1, repositories: {}, status: { requests: 0 } },
};
const digest = buffer => createHash('sha256').update(buffer).digest('hex');

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'data-manifest-'));
  const dir = join(root, 'src/data');
  mkdirSync(dir, { recursive: true });
  for (const [name, value] of Object.entries(DATASETS)) writeFileSync(join(dir, name), `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  t.after(() => {
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    rmSync(root, { recursive: true, force: true });
  });
  return { root, dir };
}

test('清单按固定顺序记录每个数据集的字节数与 sha256', async t => {
  const { root, dir } = fixture(t);
  const manifest = await buildManifest({ root });
  assert.equal(manifest.schemaVersion, 1);
  assert.ok(Number.isFinite(Date.parse(manifest.generatedAt)));
  assert.deepEqual(manifest.files.map(file => file.name), DATA_FILES);
  for (const entry of manifest.files) {
    const bytes = readFileSync(join(dir, entry.name));
    assert.equal(entry.bytes, bytes.length, entry.name);
    assert.equal(entry.sha256, digest(bytes), entry.name);
  }
  const again = await buildManifest({ root });
  assert.deepEqual(again.files, manifest.files, '相同内容必须得到相同字节数与摘要');
});

test('writeManifest / readManifest 往返，verifyManifest 检测篡改、缺失与缺项', async t => {
  const { root, dir } = fixture(t);
  const { path, manifest } = await writeManifest({ root });
  assert.equal(path, join(dir, MANIFEST_FILE));
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), manifest);
  assert.deepEqual(await readManifest({ root }), manifest);
  assert.equal((await verifyManifest({ root, manifest, required: DATA_FILES })).ok, true);

  writeFileSync(join(dir, HISTORY_FILE), '{}\n', 'utf8');
  const tampered = await verifyManifest({ root, manifest, required: DATA_FILES });
  assert.equal(tampered.ok, false);
  assert.deepEqual(tampered.files.filter(file => !file.equal).map(file => file.name), [HISTORY_FILE]);
  assert.equal(tampered.files.find(file => file.name === HISTORY_FILE).actualBytes, 3);

  rmSync(join(dir, SNAPSHOT_FILE));
  const missing = await verifyManifest({ root, manifest, required: DATA_FILES });
  assert.equal(missing.ok, false);
  assert.equal(missing.files.find(file => file.name === SNAPSHOT_FILE).actualBytes, null);

  const partial = { ...manifest, files: manifest.files.filter(file => file.name !== ACTIVITY_FILE) };
  const uncovered = await verifyManifest({ root, manifest: partial, required: DATA_FILES });
  assert.equal(uncovered.ok, false);
  assert.equal(uncovered.files.find(file => file.name === ACTIVITY_FILE).missingFromManifest, true);
});

test('清单结构校验拒绝未知版本、路径穿越、重复与错误摘要', async t => {
  const { root, dir } = fixture(t);
  const manifest = await buildManifest({ root });
  const [first] = manifest.files;
  const invalid = [
    { ...manifest, schemaVersion: 2 },
    { ...manifest, generatedAt: 'not-a-date' },
    { ...manifest, files: [] },
    { ...manifest, files: [{ ...first, name: '../escape.json' }] },
    { ...manifest, files: [{ ...first, bytes: -1 }] },
    { ...manifest, files: [{ ...first, sha256: 'ABC' }] },
    { ...manifest, files: [first, { ...first }] },
  ];
  for (const candidate of invalid) await assert.rejects(verifyManifest({ root, manifest: candidate }), /无效/);
  writeFileSync(join(dir, MANIFEST_FILE), '{', 'utf8');
  await assert.rejects(readManifest({ root }), /不是有效 JSON/);
});

test('可选派生文件只在存在时进入清单', async t => {
  const { root, dir } = fixture(t);
  const without = await buildManifest({ root, optionalFiles: DERIVED_FILES });
  assert.deepEqual(without.files.map(file => file.name), DATA_FILES);
  writeFileSync(join(dir, 'precomputed.json'), '{"boards":[]}\n', 'utf8');
  const withPrecomputed = await buildManifest({ root, optionalFiles: DERIVED_FILES });
  assert.deepEqual(withPrecomputed.files.map(file => file.name), [...DATA_FILES, 'precomputed.json']);
});

test('CLI 打印清单、--write 写入，缺文件时失败', async t => {
  const { root, dir } = fixture(t);
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: 'utf8', windowsHide: true });
  const printed = run('--root', root);
  assert.equal(printed.status, 0, printed.stderr);
  assert.deepEqual(JSON.parse(printed.stdout).files.map(file => file.name), DATA_FILES);
  assert.equal(run('--help').status, 0);
  assert.equal(run('--unknown').status, 2);
  const written = run('--root', root, '--write');
  assert.equal(written.status, 0, written.stderr);
  assert.equal(JSON.parse(written.stdout).stage, 'manifest');
  assert.deepEqual(JSON.parse(readFileSync(join(dir, MANIFEST_FILE), 'utf8')).files.map(file => file.name), DATA_FILES);
  rmSync(join(dir, SNAPSHOT_FILE));
  const failed = run('--root', root, '--write');
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /github-snapshot\.json/);
});

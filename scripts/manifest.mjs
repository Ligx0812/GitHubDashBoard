// 数据清单：为三个可交换 JSON 数据集记录字节数与 sha256，供发布 / 恢复 artifact
// 时发现截断、替换或损坏。清单本身也是 JSON（src/data/data-manifest.json，已 gitignore），
// 缺失时校验行为与旧版本一致。
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_FILES, defaultJsonDir } from '../src/data/pulse-store.mjs';

export const MANIFEST_FILE = 'data-manifest.json';
export const MANIFEST_SCHEMA_VERSION = 1;
// 预计算与目录由 precompute.mjs 重建，清单默认不覆盖它们，避免发布时被重建结果判为不一致；
// 需要时可显式加进清单（buildManifest({ optionalFiles }) / CLI --include-derived）。
export const DERIVED_FILES = ['precomputed.json', 'directory.json'];
const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SHA256 = /^[0-9a-f]{64}$/;

export function fileDigest(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

async function describeFile(path, name, { optional = false } = {}) {
  let bytes;
  try {
    bytes = await readFile(path);
  } catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    throw new Error(`数据文件缺失或不可读：${name}（${error.code || error.message}）`, { cause: error });
  }
  return { name, bytes: bytes.length, sha256: fileDigest(bytes) };
}

async function writeFileAtomic(path, text) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, text, 'utf8');
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(temporary, path);
        break;
      } catch (error) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 6) throw error;
        await new Promise(resolveDelay => setTimeout(resolveDelay, 50 * 2 ** attempt));
      }
    }
  } finally {
    try { await unlink(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

/**
 * 生成清单对象：默认覆盖三个交换数据集，固定按 DATA_FILES 顺序排列（确定性输出）。
 * optionalFiles 里不存在的文件会被跳过，用于本机可能尚未生成的派生文件。
 */
export async function buildManifest({ root = DEFAULT_ROOT, dir, files = DATA_FILES, optionalFiles = [],
  generatedAt = new Date().toISOString() } = {}) {
  const target = resolve(dir ?? defaultJsonDir(root));
  const entries = [];
  for (const name of files) entries.push(await describeFile(join(target, name), name));
  for (const name of optionalFiles) {
    const entry = await describeFile(join(target, name), name, { optional: true });
    if (entry) entries.push(entry);
  }
  return { schemaVersion: MANIFEST_SCHEMA_VERSION, generatedAt, files: entries };
}

/** 生成并原子写入 data-manifest.json；返回写入路径与清单内容。 */
export async function writeManifest({ root = DEFAULT_ROOT, dir, files, optionalFiles, generatedAt } = {}) {
  const manifest = await buildManifest({ root, dir, files, optionalFiles, generatedAt });
  const target = resolve(dir ?? defaultJsonDir(root));
  const path = join(target, MANIFEST_FILE);
  await writeFileAtomic(path, `${JSON.stringify(manifest, null, 2)}\n`);
  return { path, manifest };
}

/** 读取清单；不存在时返回 null（兼容没有清单的旧 artifact）。 */
export async function readManifest({ root = DEFAULT_ROOT, dir } = {}) {
  const path = join(resolve(dir ?? defaultJsonDir(root)), MANIFEST_FILE);
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${MANIFEST_FILE} 不是有效 JSON`, { cause: error });
  }
}

export function assertManifestShape(manifest) {
  const fail = message => { throw new Error(`${MANIFEST_FILE} 无效：${message}`); };
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) fail('必须是 JSON 对象');
  if (manifest.schemaVersion !== MANIFEST_SCHEMA_VERSION) fail(`schemaVersion 必须是 ${MANIFEST_SCHEMA_VERSION}`);
  if (typeof manifest.generatedAt !== 'string' || !Number.isFinite(Date.parse(manifest.generatedAt))) fail('generatedAt 不是有效时间');
  if (!Array.isArray(manifest.files) || !manifest.files.length) fail('files 必须是非空数组');
  const seen = new Set();
  for (const entry of manifest.files) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail('files 条目必须是对象');
    if (typeof entry.name !== 'string' || !entry.name || entry.name !== basename(entry.name)) fail('文件 name 必须是同目录文件名');
    if (seen.has(entry.name)) fail(`文件 ${entry.name} 重复出现`);
    seen.add(entry.name);
    if (!Number.isSafeInteger(entry.bytes) || entry.bytes < 0) fail(`${entry.name} 的 bytes 不是非负安全整数`);
    if (typeof entry.sha256 !== 'string' || !SHA256.test(entry.sha256)) fail(`${entry.name} 的 sha256 不是 64 位小写十六进制`);
  }
  return manifest;
}

/**
 * 逐文件核对清单声明的字节数与 sha256。required 中的文件必须出现在清单里，
 * 防止篡改后的清单只列出少数文件。返回 { ok, dir, files }，不抛业务结论（结构错误才抛）。
 */
export async function verifyManifest({ root = DEFAULT_ROOT, dir, manifest, required = [] } = {}) {
  assertManifestShape(manifest);
  const target = resolve(dir ?? defaultJsonDir(root));
  const files = [];
  let ok = true;
  for (const entry of manifest.files) {
    let actual = null;
    try {
      actual = await readFile(join(target, entry.name));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const sha256 = actual ? fileDigest(actual) : null;
    const equal = actual !== null && actual.length === entry.bytes && sha256 === entry.sha256;
    if (!equal) ok = false;
    files.push({ name: entry.name, expectedBytes: entry.bytes, actualBytes: actual?.length ?? null,
      expectedSha256: entry.sha256, actualSha256: sha256, equal });
  }
  for (const name of required) {
    if (manifest.files.some(entry => entry.name === name)) continue;
    ok = false;
    files.push({ name, expectedBytes: null, actualBytes: null, expectedSha256: null, actualSha256: null, equal: false, missingFromManifest: true });
  }
  return { ok, dir: target, files };
}

function usage() {
  return `用法: node scripts/manifest.mjs [选项]

默认打印清单 JSON；--write 写入 src/data/data-manifest.json。

选项:
  --root <目录>        仓库根目录（默认脚本所在仓库）
  --dir <目录>         JSON 目录（默认 <root>/src/data）
  --write              写入 data-manifest.json 而不是只打印
  --include-derived    把已存在的 precomputed.json / directory.json 也写进清单
  --help               显示本说明`;
}

export function parseArguments(argv) {
  const options = { root: DEFAULT_ROOT, dir: null, write: false, includeDerived: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    if (arg === '--write') { options.write = true; continue; }
    if (arg === '--include-derived') { options.includeDerived = true; continue; }
    const value = argv[index + 1];
    if (arg === '--root' || arg === '--dir') {
      if (!value || value.startsWith('--')) throw new Error(`${arg} 缺少参数`);
      index += 1;
      options[arg === '--root' ? 'root' : 'dir'] = resolve(value);
      continue;
    }
    throw new Error(`未知参数: ${arg}`);
  }
  return options;
}

async function main() {
  let options;
  try {
    options = parseArguments(process.argv.slice(2));
  } catch (error) {
    console.error(`error: ${error.message}\n\n${usage()}`);
    process.exitCode = 2;
    return;
  }
  if (options.help) { console.log(usage()); return; }
  const shared = { root: options.root, dir: options.dir,
    optionalFiles: options.includeDerived ? DERIVED_FILES : [] };
  try {
    if (options.write) {
      const { path, manifest } = await writeManifest(shared);
      console.log(JSON.stringify({ stage: 'manifest', path, generatedAt: manifest.generatedAt, files: manifest.files.length }));
      return;
    }
    console.log(JSON.stringify(await buildManifest(shared)));
  } catch (error) {
    console.error(`error: ${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();

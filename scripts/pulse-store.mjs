import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_FILES, defaultDbPath, defaultJsonDir, mirrorJsonToStore, openPulseStore } from '../src/data/pulse-store.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function usage() {
  return `用法: node scripts/pulse-store.mjs <命令> [选项]

命令:
  import    把 src/data 的三个 JSON 导入 SQLite（单事务，先清空）
  export    从 SQLite 按原格式重建三个 JSON（原子替换）
  verify    逐字节检查 SQLite 重建结果与磁盘 JSON 是否一致
  mirror    import + verify，供采集结束后镜像使用
  stats     输出数据库与数据集统计

选项:
  --root <目录>   仓库根目录（默认脚本所在仓库）
  --db <文件>     SQLite 文件（默认 <root>/src/data/pulse.db）
  --dir <目录>    JSON 目录（默认 <root>/src/data）
  --json          以 JSON 输出（默认）`;
}

function parseArguments(argv) {
  const options = { command: null, root: ROOT, db: null, dir: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    if (arg === '--json') continue;
    if (!arg.startsWith('--')) {
      if (options.command) throw new Error(`多余参数: ${arg}`);
      options.command = arg;
      continue;
    }
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`${arg} 缺少参数`);
    index += 1;
    if (arg === '--root') options.root = resolve(value);
    else if (arg === '--db') options.db = resolve(value);
    else if (arg === '--dir') options.dir = resolve(value);
    else throw new Error(`未知参数: ${arg}`);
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
  if (!options.command) { console.error(usage()); process.exitCode = 2; return; }
  const shared = { root: options.root, dbPath: options.db, jsonDir: options.dir };
  try {
    if (options.command === 'mirror') {
      const result = await mirrorJsonToStore(shared);
      console.log(JSON.stringify({ stage: 'store-mirror', ...result }));
      if (!result.verification.ok) process.exitCode = 1;
      return;
    }
    const store = await openPulseStore(shared);
    try {
      if (options.command === 'import') {
        const imported = await store.importJson({ dir: store.jsonDir });
        console.log(JSON.stringify({ stage: 'store-import', dbPath: store.dbPath, ...imported }));
      } else if (options.command === 'export') {
        const exported = await store.exportJson({ dir: store.jsonDir });
        console.log(JSON.stringify({ stage: 'store-export', ...exported }));
      } else if (options.command === 'verify') {
        const verification = await store.verifyJson({ dir: store.jsonDir });
        console.log(JSON.stringify({ stage: 'store-verify', ...verification }));
        if (!verification.ok) process.exitCode = 1;
      } else if (options.command === 'stats') {
        console.log(JSON.stringify({ stage: 'store-stats', dbPath: store.dbPath, jsonDir: store.jsonDir, files: DATA_FILES, ...store.stats() }));
      } else {
        throw Object.assign(new Error(`未知命令: ${options.command}\n\n${usage()}`), { usage: true });
      }
    } finally {
      store.close();
    }
  } catch (error) {
    console.error(`error: ${error.message}`);
    if (error.cause?.message) console.error(`cause: ${error.cause.message}`);
    process.exitCode = error.usage ? 2 : 1;
  }
}

await main();

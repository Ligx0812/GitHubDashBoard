import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DIRECTORY_CHUNK_SIZE, writePrecomputed } from '../src/data/precompute.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function usage() {
  return `用法: node scripts/precompute.mjs [选项]

把采集数据装配成首屏预计算文件 src/data/precomputed.json（榜单、指标、分类、业务观察）、
目录 src/data/directory.json（可用工程 + 派生字段），以及静态精简模式用的按块目录
src/data/directory/index.json 与 chunk-000.json、chunk-001.json…（每块 ${DIRECTORY_CHUNK_SIZE} 个工程）。

选项:
  --root <目录>      仓库根目录（默认脚本所在仓库）
  --source <来源>    auto（默认，按有效增星窗口、采样时间和快照时间选源）、db、json
  --out <文件>       输出文件（默认 <root>/src/data/precomputed.json）
  --dry-run          只计算与报告，不写文件（也不清理旧块）
  --json             以 JSON 输出（默认）`;
}

export function parseArguments(argv) {
  const options = { root: null, source: 'auto', out: null, dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    if (arg === '--dry-run') { options.dryRun = true; continue; }
    if (arg === '--json') continue;
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`${arg} 缺少参数`);
    index += 1;
    if (arg === '--root') options.root = resolve(value);
    else if (arg === '--source') options.source = value;
    else if (arg === '--out') options.out = resolve(value);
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
  const startedAt = performance.now();
  try {
    const result = await writePrecomputed({ root: options.root ?? ROOT, source: options.source, out: options.out, dryRun: options.dryRun });
    console.log(JSON.stringify({ stage: 'precompute', elapsedMs: Math.round(performance.now() - startedAt), ...result }));
  } catch (error) {
    console.error(`error: ${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();

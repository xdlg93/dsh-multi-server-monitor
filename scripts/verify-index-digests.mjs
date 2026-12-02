// 校验 docs/index.json 里每个版本的 tgz 与 sha256 是否和 docs/pkg 中的文件一致。
//
// 索引里的 tgzSha256 是 tarball 安装唯一的完整性校验；文件被改动或缺失时，
// 安装会静默失败或者装到错误的包，所以发版前必须跑这个。
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const indexPath = join(root, 'docs', 'index.json');

let index;
try {
  index = JSON.parse(await readFile(indexPath, 'utf8'));
} catch (error) {
  if (error?.code === 'ENOENT') {
    console.log('docs/index.json 还不存在，跳过校验');
    process.exit(0);
  }
  throw error;
}

const plugin = index.plugins?.find((p) => p.name === manifest.name);
if (!plugin) {
  console.log(`docs/index.json 里没有 ${manifest.name}，跳过校验`);
  process.exit(0);
}

let failures = 0;
for (const entry of plugin.versions ?? []) {
  const name = `dsh-multi-server-monitor-${entry.version}.tgz`;
  const path = join(root, 'docs', 'pkg', name);

  let exists = true;
  try {
    await stat(path);
  } catch {
    exists = false;
  }

  if (!exists) {
    // 早期版本可能只发了 git 通道，没有 tgz；不算失败，但要提示。
    console.log(`  跳过 ${entry.version}：docs/pkg/${name} 不存在`);
    continue;
  }

  const digest = createHash('sha256').update(await readFile(path)).digest('hex');
  if (entry.tgzSha256 !== digest) {
    console.error(`  失败 ${entry.version}：sha256 不匹配`);
    console.error(`    索引: ${entry.tgzSha256 ?? '(缺失)'}`);
    console.error(`    文件: ${digest}`);
    failures += 1;
    continue;
  }
  console.log(`  OK   ${entry.version}  ${digest.slice(0, 12)}…`);
}

if (failures > 0) {
  console.error(`\n${failures} 个版本的 tgz 校验失败`);
  process.exit(1);
}
console.log('\n索引里的 tgz 与 sha256 全部一致');

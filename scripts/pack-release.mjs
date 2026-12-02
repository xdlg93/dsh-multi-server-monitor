// 把可发布的 tarball 打进 docs/pkg/，由 GitHub Pages 直接提供。
//
// 市场索引默认走 git 安装，需要能访问 github.com。网络受限的用户可以改用
// 同一版本的 tgz 直链，所以每次发版都留一个包在 docs/pkg/ 里。
import { execFileSync } from 'node:child_process';
import { mkdir, readdir, rename, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const target = join(root, 'docs', 'pkg');
await mkdir(target, { recursive: true });
// 旧版本的包要留着：索引里保留了每个版本的下载链接，删掉就会变 404。

// 记下打包前的文件，打包后只认「新增的那一个」。
// 早期版本用 endsWith('.tgz') 兜底匹配，结果在 pnpm 输出名与目标名不一致时
// 误拿了旧版本包去 rename，把上一版的 tarball 覆盖掉了（0.0.2 发布时踩到）。
const before = new Set((await readdir(target)).filter((n) => n.endsWith('.tgz')));

execFileSync('pnpm', ['pack', '--pack-destination', target], { cwd: root, stdio: 'inherit' });

const wanted = `dsh-multi-server-monitor-${manifest.version}.tgz`;
const after = (await readdir(target)).filter((n) => n.endsWith('.tgz'));

// 优先认本次新增的文件；pnpm 直接产出目标名时它也算「新增」
const fresh = after.filter((n) => !before.has(n));
const produced = fresh.find((n) => n === wanted)
  ?? fresh[0]
  ?? (after.includes(wanted) ? wanted : undefined);

if (!produced) {
  throw new Error(
    `pnpm pack 没有产出新的 tarball（打包前 ${before.size} 个，打包后 ${after.length} 个）`,
  );
}
if (produced !== wanted) await rename(join(target, produced), join(target, wanted));

console.log(`Wrote docs/pkg/${wanted}`);
console.log(`https://xdlg93.github.io/dsh-multi-server-monitor/pkg/${wanted}`);

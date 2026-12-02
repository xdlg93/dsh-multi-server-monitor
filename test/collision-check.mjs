// 全面扫描两个插件之间可能冲突的全局标识符。
//
// 这条检查来自两次真实故障：patch 条目 id 相同导致一个插件被顶掉，
// locale 命名空间相同导致客户端同步整体失败。
// 只靠全局替换改名会漏掉不带连字符的键，所以这里把键名逐个列出来比对。
//
// 原插件目录是只读参考：路径固定，找不到就跳过（别人机器上没有它）。
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
const R = join(dirname(fileURLToPath(import.meta.url)), '..', '..') + '/'
const OLD = R + 'dsh-server-monitor/'
if (!existsSync(OLD + 'client.js')) {
  console.log('跳过：没有原插件目录可比对')
  process.exit(0)
}
const files = {
  oldClient: OLD + 'client.js',
  newClient: join(dirname(fileURLToPath(import.meta.url)), '..', 'client.js'),
  oldIdx: OLD + 'index.js',
  newIdx: join(dirname(fileURLToPath(import.meta.url)), '..', 'index.js'),
  oldYml: OLD + 'cordis.patch.yml',
  newYml: join(dirname(fileURLToPath(import.meta.url)), '..', 'cordis.patch.yml'),
}
const src = Object.fromEntries(Object.entries(files).map(([k, p]) => [k, readFileSync(p, 'utf8')]))

const checks = [
  ['locale 命名空间', /locale\.register\('([^']+)'/g, 'oldClient', 'newClient'],
  ['locale bind', /locale\.bind\('([^']+)'/g, 'oldClient', 'newClient'],
  ['路由前缀', /ROUTE_PREFIX = '([^']+)'/g, 'oldIdx', 'newIdx'],
  ['patch id', /- id:\s*(\S+)/g, 'oldYml', 'newYml'],
  ['插件名', /export const name = '([^']+)'/g, 'oldIdx', 'newIdx'],
  ['客户端模块 id', /window\.__ModuleLoader__\.load\(\{\s*\n\s*id: '([^']+)'/g, 'oldClient', 'newClient'],
  ['工具名', /name: '((?:multi_)?server_[a-z]+)'/g, 'oldIdx', 'newIdx'],
]
let bad = 0
for (const [label, re, a, b] of checks) {
  const va = [...src[a].matchAll(re)].map((m) => m[1])
  const vb = [...src[b].matchAll(re)].map((m) => m[1])
  const shared = va.filter((x) => vb.includes(x))
  console.log(`${shared.length ? 'CONFLICT' : 'ok      '}  ${label.padEnd(14)} 旧=${JSON.stringify(va)} 新=${JSON.stringify(vb)}`)
  bad += shared.length
}
process.exit(bad ? 1 : 0)

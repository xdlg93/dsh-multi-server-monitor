// 冒烟检查：在真实 cordis Context 里跑 apply()，等一轮采集后逐个请求所有路由。
//
// 这条检查来自一次真实故障：maxDiskPct 在重构中被删掉，
// /hosts 和 /summary 每次调用都抛 ReferenceError，看板一直卡在「读取中」。
// 单元测试覆盖不到「路由被调用时函数是否都存在」，只有真跑一遍才看得见。
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
// 宿主路径会随安装位置变化，从环境变量或默认位置找，找不到就跳过
const HARNESS = process.env.DSH_HARNESS_ROOT || '/mnt/sda/xdl/DSH/deepseek-harness'
const { Context } = await import(`${HARNESS}/vendor/cordis/lib/index.js`)
  .catch(() => ({ Context: null }))

// index.js 依赖 @deepseek-ai/schemastery。DSH 升级后这个包从 profile 的
// node_modules 挪到了 harness 的 vendor 目录，所以这里按需补一个软链接，
// 让插件源码能用和运行时相同的版本完成导入。导入完成后立刻清理，
// 不在仓库里留下 node_modules。
const { mkdirSync, symlinkSync, existsSync, rmSync, readdirSync } = await import('node:fs')

let createdNodeModules = false
{
  const scopeDir = join(root, 'node_modules', '@deepseek-ai')
  const link = join(scopeDir, 'schemastery')
  const target = join(HARNESS, 'vendor', 'schemastery')
  if (!existsSync(link) && existsSync(target)) {
    createdNodeModules = !existsSync(join(root, 'node_modules'))
    mkdirSync(scopeDir, { recursive: true })
    try { symlinkSync(target, link, 'dir') } catch { /* 并发时可能已被创建 */ }
  }
}

function cleanupNodeModules() {
  if (!createdNodeModules) return
  try {
    // 只在没有其它内容时删除，避免删掉别人的依赖
    if (readdirSync(join(root, 'node_modules')).length === 1) {
      rmSync(join(root, 'node_modules'), { recursive: true, force: true })
    }
  } catch { /* 清理失败不影响检查结果 */ }
}

if (!Context) {
  console.log('跳过：找不到 DSH 的 cordis，冒烟检查需要真实宿主环境')
  process.exit(0)
}

const mod = await import(join(root, 'index.js'))
cleanupNodeModules()
const routes = []
const ctx = new Context()
ctx.provide('webServer', { register: (r) => { routes.push(r); return () => {} } })
ctx.provide('tools', { register: () => {} })
ctx.provide('timer', { interval: () => () => {} })
await mod.apply(ctx, mod.Config({}))

// 等一轮采集完成，让 lastRecord 有值：空记录不会触发渲染路径上的大部分代码
await new Promise((r) => setTimeout(r, 5000))

const server = createServer(async (req, res) => {
  const r = routes.find((x) => x.path === req.url.split('?')[0])
  if (!r) { res.writeHead(404); res.end('no route'); return }
  try {
    await r.handler(req, res)
  } catch (e) {
    res.writeHead(500)
    res.end(`handler threw: ${e.message}`)
  }
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}`
const prefix = '/api/dsh-multi-server-monitor'

const cases = [
  ['GET', `${prefix}/hosts`, 200],
  ['GET', `${prefix}/summary`, 200],
  ['GET', `${prefix}/incidents`, 200],
  ['GET', `${prefix}/trend`, 200],
  ['GET', `${prefix}/thresholds`, 200],
  ['GET', `${prefix}/traffic`, 200],
  ['GET', `${prefix}/baseline`, 200],
  ['GET', `${prefix}/targets`, 200],
]
let failed = 0
for (const [method, path, want] of cases) {
  const r = await fetch(base + path, { method })
  const ok = r.status === want
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${method} ${path} -> ${r.status}`)
  if (!ok) {
    failed += 1
    console.log('   ', (await r.text()).slice(0, 200))
  }
}
server.close()
process.exit(failed ? 1 : 0)

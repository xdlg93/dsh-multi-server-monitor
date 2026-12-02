// 远程链路端到端脚本：用本地 sh 执行真实探针，跑完整 Sampler，
// 验证解析 → 归因 → 采样窗口这条路径。不依赖远程机器，也不改生产数据。
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import * as R from '../src/remote-parse.js'
import { Sampler } from '../src/sampler.js'

const here = dirname(fileURLToPath(import.meta.url))
const PROBE = join(here, '..', 'src', 'remote-probe.sh')

class ProbeHost {
  constructor() { this.kind = 'ssh'; this.name = 'probe'; this.snap = null; this.caps = null }
  async fetch() {
    const text = execFileSync('sh', [PROBE], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    const sec = R.splitSections(text)
    const meta = R.parseMeta(sec.META)
    this.snap = {
      meta, cpu: R.parseCpu(sec.CPU), load: R.parseLoad(sec.LOAD), psi: R.parsePsi(sec.PSI),
      mem: R.parseMemInfo(sec.MEM), mounts: R.parseMounts(sec.MOUNTS), df: R.parseDf(sec.DF),
      diskstats: sec.DISKSTATS, netdev: sec.NETDEV, snmp: sec.SNMP,
      procs: R.parseProcs(sec.PROCS), cgroups: R.parseCgroups(sec.CGROUPS),
      gpu: R.parseGpu(sec.GPU), docker: R.parseDocker(sec.DOCKER),
    }
    this.caps = {
      nvidia: meta.nvidia, docker: meta.docker, cgroup_v2: meta.cgroup_v2, psi: meta.psi,
      ncpu: meta.ncpu, mem_total_bytes: meta.mem_total_bytes, platform: 'linux', can_pss: false,
    }
    return this.snap
  }
}

const host = new ProbeHost()
const t0 = Date.now()
await host.fetch()
const probeMs = Date.now() - t0
const s = new Sampler(host, host.caps)
// 与 index.js 的远程路径一致：先取快照，等 300ms，再取一份
await s.snapshot()
await new Promise((r) => setTimeout(r, 300))
await host.fetch()
const rec = await s.sample({ host: 'probe', pss: false })

const checks = [
  ['探针 5 秒内完成', probeMs < 5000, `${probeMs}ms`],
  // 两份探针之间的真实间隔约 3 秒，如果退回本地计时会得到 0.3 秒
  ['采样窗口用远端时间戳', rec.elapsed > 1.5 && rec.elapsed < 6, `${rec.elapsed}s`],
  // CPU 是两次快照之差；如果采样前没重新取快照，这里会恒为 null
  ['CPU 有值', rec.cpu !== null && rec.cpu.util >= 0, JSON.stringify(rec.cpu?.util)],
  ['CPU 归因有核数', (rec.attr.cpu_total_cores || 0) > 0, String(rec.attr.cpu_total_cores)],
  ['内存有值', rec.mem?.used_pct > 0, `${rec.mem?.used_pct}%`],
  ['磁盘有值', rec.disks.length > 0, `${rec.disks.length} 个挂载点`],
  ['GPU 归因到容器', rec.attr.gpu_units[0]?.type === 'container', rec.attr.gpu_units[0]?.name],
  ['CPU 归因有结果', rec.attr.cpu_units.length > 0, `${rec.attr.cpu_units.length} 个 unit`],
  ['内存归因有结果', rec.attr.mem_units.length > 0, `${rec.attr.mem_units.length} 个 unit`],
]
let failed = 0
for (const [name, ok, detail] of checks) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`)
  if (!ok) failed += 1
}
process.exit(failed ? 1 : 0)

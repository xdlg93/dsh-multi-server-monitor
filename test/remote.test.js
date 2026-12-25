/**
 * 远程采集的解析与归因测试。
 *
 * 全部用固定样本跑纯函数：解析逻辑不能依赖一台真实的远程机器，
 * 否则每次改都要手动连机器验证，回归也就无从谈起。
 * 样本的形状取自真实的 remote-probe.sh 输出（本机 4000 进程、4 卡 GPU、2 个容器）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import * as R from '../src/remote-parse.js'
import * as A from '../src/attribute.js'
import * as C from '../src/collector.js'

const CID = 'a'.repeat(64)

const SAMPLE = `===META===
1796224631788
384
1056342704
1
1
1
1
===CPU===
cpu  1000 0 500 8000 100 0 0 0 0 0
===LOAD===
3.31 2.19 1.92 5/9421 1191394
===PSI===
some avg10=1.50 avg60=0.00 avg300=0.00 total=724653631
full avg10=0.00 avg60=0.00 avg300=0.00 total=0
@@
some avg10=2.50 avg60=0.00 avg300=0.00 total=36794
@@
some avg10=3.50 avg60=0.00 avg300=0.00 total=148951292
===MEM===
MemTotal:       1056342704 kB
MemAvailable:    800000000 kB
SwapTotal:             0 kB
SwapFree:              0 kB
Cached:          100000000 kB
===MOUNTS===
/dev/nvme0n1p2 / ext4 rw,relatime 0 0
/dev/shm /dev/shm tmpfs rw 0 0
/dev/sdb1 /mnt/sdb ext4 rw 0 0
===DF===
D|/|/dev/nvme0n1p2|1888559353856|735773630464|1056776691712
D|/dev/shm|tmpfs|540847464448|149938176|540697526272
D|/mnt/sdb|/dev/sdb1|15873631350784|28672|15873614544896
I|/|117178368|113410624
===DISKSTATS===
   8       0 nvme0n1 1000 0 5000 100 2000 0 8000 200 0 300 400
   8       1 nvme0n1p1 10 0 50 1 20 0 80 2 0 3 4
===NETDEV===
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0
  eth0: 5000 50 0 0 0 0 0 0 8000 80 0 0 0 0 0 0
===SNMP===
Tcp: InSegs OutSegs RetransSegs CurrEstab
Tcp: 1000 2000 3 42
===PROCS===
37685|46932|VLLM::Worker_TP|37194|100|200|container:${CID}
37686|46932|VLLM::Worker_TP|37194|100|200|container:${CID}
100|296|nginx|1|500|100|service:nginx.service
200|300|nginx|100|300|100|service:nginx.service
300|400|bash|1|50|10|proc:bash
301|401|bash|2|50|10|proc:bash|2
===CGROUPS===
${CID}|511649792000|2780237824
===GPU===
0, GPU-aaa, NVIDIA RTX, 80, 90000, 97887, 65, 400.0, 600.0
@@
GPU-aaa, 37685, 90000
===DOCKER===
${CID}|vllm-ds41-csf|vllm:csf|Up 7 days
`

function sections() {
  return R.splitSections(SAMPLE)
}

test('splitSections 按 TAG 切段且保留空段', () => {
  const s = sections()
  assert.ok(s.META && s.CPU && s.PROCS)
  assert.equal(s.MOUNTS.includes('===CPU==='), false, '段内不应含下一个标签')
})

test('parseMeta 读出时间戳、核数与能力开关', () => {
  const m = R.parseMeta(sections().META)
  assert.equal(m.ts_ms, 1796224631788)
  assert.equal(m.ncpu, 384)
  assert.equal(m.mem_total_bytes, 1056342704 * 1024)
  assert.equal(m.nvidia, true)
  assert.equal(m.docker, true)
})

test('parseMeta 识别远端 vnstat 能力', () => {
  const m = R.parseMeta([
    '1796224631788', '8', '1000', '0', '0', '0', '0',
    '1', 'vnStat 2.10 by Teemu Toivola', 'Available interfaces: enp1s0', 'enp1s0',
  ].join('\n'))
  assert.equal(m.vnstat.available, true)
  assert.equal(m.vnstat.version, '2.10')
  assert.deepEqual(m.vnstat.interfaces, ['enp1s0'])
  assert.equal(m.vnstat.default_interface, 'enp1s0')
  // 老版本远端脚本没有这几行时按不可用处理，不能报错
  const old = R.parseMeta('1796224631788\n8\n1000\n0\n0\n0\n0')
  assert.equal(old.vnstat.available, false)
})

test('parseMeta 兼容只给秒的 date', () => {
  const m = R.parseMeta('1796224631\n8\n1000\n0\n0\n0\n0')
  assert.equal(m.ts_ms, 1796224631000, '秒要换算成毫秒')
  assert.equal(m.psi, false)
})

test('parseCpu / parseLoad / parsePsi 与本地解析同口径', () => {
  const s = sections()
  const cpu = R.parseCpu(s.CPU)
  assert.equal(cpu.user, 1000)
  assert.equal(cpu.idle, 8000)
  const load = R.parseLoad(s.LOAD)
  assert.equal(load.load1, 3.31)
  assert.equal(load.procs_running, 5)
  const psi = R.parsePsi(s.PSI)
  assert.equal(psi.cpu.avg10, 1.5)
  assert.equal(psi.memory.avg10, 2.5)
  assert.equal(psi.io.avg10, 3.5)
})

test('parseMemInfo 用 MemAvailable 算使用率', () => {
  const mem = R.parseMemInfo(sections().MEM)
  assert.equal(mem.total, 1056342704 * 1024)
  // (1056342704 - 800000000) / 1056342704 = 24.27%
  assert.equal(mem.used_pct, 24.27)
  assert.equal(mem.swap_used_pct, null, '没有 swap 时不给数字')
})

test('parseDf 把字节换算成 statfs 口径', () => {
  const df = R.parseDf(sections().DF)
  const root = df.get('/')
  assert.equal(root.bsize, 512)
  assert.equal(root.blocks, Math.round(1888559353856 / 512))
  assert.equal(root.bfree, Math.round((1888559353856 - 735773630464) / 512))
  assert.equal(root.files, 117178368)
  assert.equal(root.ffree, 113410624)
})

test('readDisks 在远程快照上产出与本地相同形状的记录', async () => {
  const s = sections()
  const host = {
    snap: {
      mounts: s.MOUNTS,
      df: R.parseDf(s.DF),
    },
  }
  const disks = await C.readDisks(host)
  // tmpfs 被 SKIP_FS 过滤，只剩 / 和 /mnt/sdb
  assert.equal(disks.length, 2)
  assert.equal(disks[0].mount, '/')
  assert.equal(disks[0].block_dev, 'nvme0n1')
  // 已用 / (已用 + 可用)，与 df 口径一致
  assert.ok(disks[0].used_pct > 40 && disks[0].used_pct < 42, `实际 ${disks[0].used_pct}`)
  assert.equal(disks[0].inode_pct, 3.22)
  assert.equal(disks[1].mount, '/mnt/sdb')
})

test('parseProcs 还原合并行与普通进程行', () => {
  const procs = R.parseProcs(sections().PROCS)
  assert.equal(procs.length, 6)
  const agg = procs.find((p) => p.comm === 'bash' && p.proc_count === 2)
  assert.ok(agg, '聚合行要带 proc_count')
  assert.equal(agg.unit, 'proc:bash')
  const container = procs.find((p) => p.unit.startsWith('container:'))
  assert.equal(container.proc_count, 1)
})

test('aggregateRemoteProcs 按 unit 汇总 ticks 与内存', () => {
  const units = R.aggregateRemoteProcs(R.parseProcs(sections().PROCS))
  const vllm = units.get(`container:${CID}`)
  assert.equal(vllm.ticks, 200, '两个 worker 各 100 ticks')
  assert.equal(vllm.rss_pages, 400)
  assert.equal(vllm.proc_count, 2)
  const nginx = units.get('service:nginx.service')
  assert.equal(nginx.ticks, 800)
  const bash = units.get('proc:bash')
  assert.equal(bash.proc_count, 3, '1 + 2 个合并进程')
})

test('attributeCpu 在远程记录上按 unit 聚合且挑出主进程', () => {
  const procs = R.parseProcs(sections().PROCS).map((p) => ({
    ...p, utime: p.ticks * 2, stime: 0,
  }))
  const prev = new Map(procs.map((p) => [A.procKey(p), { ...p, utime: p.ticks }]))
  const r = A.attributeCpu(prev, procs, 1, 4, new Map())
  const nginx = r.units.find((u) => u.name === 'nginx.service')
  assert.ok(nginx, '应按 service unit 归并')
  // nginx 两个进程增量各 (1000-500) 与 (600-300)，合计 800 ticks / 100 HZ / 1s = 8 核
  assert.equal(nginx.cpu_cores, 8)
  assert.equal(nginx.main_pid, 100, 'ppid=1 在组外，100 是主进程')
})

test('attributeMemory 在远程记录上用 RSS 并沿用 cgroup 容器口径', async () => {
  const s = sections()
  const procs = R.parseProcs(s.PROCS)
  const host = { snap: { cgroups: R.parseCgroups(s.CGROUPS) } }
  const units = await A.attributeMemory(host, procs, new Map(), { pss: false })
  const vllm = units.find((u) => u.name === CID)
  assert.equal(vllm.source, 'cgroup')
  assert.equal(vllm.mem_bytes, 511649792000 - 2780237824, '要减掉 inactive_file')
  const nginx = units.find((u) => u.name === 'nginx.service')
  assert.equal(nginx.source, 'rss')
  assert.equal(nginx.mem_bytes, 200 * 4096)
})

test('attributeGpu 用进程表给出的 unit，不依赖 cgroup 路径', () => {
  const s = sections()
  const gpu = R.parseGpu(s.GPU)
  // 必须走 scanProcesses：容器与服务在远程模式下是逐个进程展开的，
  // 直接拿 parseProcs 的结果只能看到合并行，GPU 进程 pid 就查不到了。
  const host = { snap: { procs: R.parseProcs(s.PROCS) } }
  const pidUnits = new Map()
  return A.scanProcesses(host).then((procs) => {
    for (const p of procs) pidUnits.set(p.pid, p.unit)
    const units = A.attributeGpu(gpu.procs, [], gpu.gpus, new Map(), pidUnits)
    assert.equal(units.length, 1)
    assert.equal(units[0].unit, `container:${CID}`)
    assert.equal(units[0].gpu_mem_mb, 90000)
    assert.deepEqual(units[0].gpu_indexes, [0])
  })
})

test('远程 scanProcesses 展开容器与服务，合并普通进程', async () => {
  // 容器和服务要逐个进程给出来，GPU 归因靠 pid 反查 unit；
  // 普通进程上千个，合并成一行才传得动。
  const host = { snap: { procs: R.parseProcs(sections().PROCS) } }
  const procs = await A.scanProcesses(host)
  const pids = procs.map((p) => p.pid)
  assert.ok(pids.includes(37685), '容器里的 GPU 进程必须能按 pid 查到')
  assert.ok(pids.includes(37686))
  assert.equal(pids.filter((p) => p === 100 || p === 200).length, 2, '服务的两个进程都要展开')
  const bash = procs.filter((p) => p.unit === 'proc:bash')
  assert.equal(bash.length, 1, '普通进程合并成一行')
  assert.equal(bash[0].proc_count, 3)
})

test('parseGpu 算出显存与功耗占比', () => {
  const gpu = R.parseGpu(sections().GPU)
  assert.equal(gpu.gpus.length, 1)
  assert.equal(gpu.gpus[0].mem_used_pct, 91.94)
  assert.equal(gpu.gpus[0].power_pct, 66.67)
  assert.equal(gpu.procs[0].mem_mb, 90000)
})

test('缺段时各解析器返回空而不是抛错', () => {
  const empty = R.splitSections('')
  assert.deepEqual(R.parseProcs(undefined), [])
  assert.equal(R.parseCpu(undefined), null)
  assert.equal(R.parseMemInfo(undefined), null)
  assert.equal(R.parseDf(undefined).size, 0)
  assert.deepEqual(R.parseDocker(undefined), [])
  assert.deepEqual(R.parseGpu(undefined), { gpus: [], procs: [] })
  assert.equal(R.parsePsi(undefined).cpu, null)
  assert.equal(R.parseMeta(undefined).ncpu, 0)
  assert.equal(R.parseLoad(undefined).load1, null, '缺 LOAD 段时不给负载数字，避免看板显示 0')
  assert.deepEqual(Object.keys(empty), [])
})

test('远程快照的容器名能换回可读名字', () => {
  const s = sections()
  const containers = R.parseDocker(s.DOCKER)
  const units = [{ unit: `container:${CID}`, type: 'container', name: CID }]
  A.resolveContainerNames([units], containers)
  assert.equal(units[0].name, 'vllm-ds41-csf')
  assert.equal(units[0].image, 'vllm:csf')
})

test('探针遇到无 GPU 驱动时必须正常退出', async () => {
  // 实际故障：目标机装了 nvidia-smi 但驱动没加载，它会往 stdout 打报错、
  // 以 0 退出。SSH 客户端看到非零退出码会丢弃已经收完的 stdout，
  // 插件表现为「采集错误」且没有任何数据。
  // 这里用 PATH 里的假 nvidia-smi 模拟这台机器。
  const { mkdtemp, writeFile, chmod, rm, readFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join, dirname } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')

  const root = await mkdtemp(join(tmpdir(), 'probe-gpu-'))
  const fake = join(root, 'nvidia-smi')
  await writeFile(fake, '#!/bin/sh\necho "NVIDIA-SMI has failed because it couldn\'t communicate with the NVIDIA driver."\nexit 0\n')
  await chmod(fake, 0o755)

  const script = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'remote-probe.sh')
  const env = { ...process.env, PATH: `${root}:${process.env.PATH}` }
  const { stdout } = await promisify(execFile)('sh', [script], { env, maxBuffer: 32 * 1024 * 1024 })

  assert.equal(stdout.includes('NVIDIA-SMI has failed'), false, '报错不能混进 GPU 段')
  assert.ok(stdout.includes('===GPU==='), 'GPU 段仍要存在，只是为空')
  assert.ok(stdout.includes('===DOCKER==='), '后续段落必须完整')
  assert.ok(stdout.includes('===PROCS==='))

  // 退出码必须为 0：非零会让 SSH 客户端丢掉全部输出
  const r = await promisify(execFile)('sh', [script], { env, maxBuffer: 32 * 1024 * 1024 })
    .then(() => 0, (e) => e.code ?? 1)
  assert.equal(r, 0, '脚本必须以 0 退出')

  await rm(root, { recursive: true, force: true })
})

test('GPU 段混入 nvidia-smi 报错时不产生假 GPU', () => {
  const gpu = R.parseGpu('NVIDIA-SMI has failed because it could not communicate with the driver.\n@@\n')
  assert.deepEqual(gpu.gpus, [], '报错文本不能被当成 GPU 行')
  assert.deepEqual(gpu.procs, [])
})

test('总览表与概览卡的磁盘口径必须一致', async () => {
  // 实际故障：总览表显示 60.45%（最满单盘），概览卡显示 6.23%（按块设备去重后的合计），
  // 用户会以为其中一处算错了。现在两处都用合计口径。
  const { readFile } = await import('node:fs/promises')
  const { fileURLToPath } = await import('node:url')
  const { dirname, join } = await import('node:path')
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  const src = await readFile(join(root, 'index.js'), 'utf8')
  const fn = new Function(src.match(/function aggregateDiskPct[\s\S]*?\n}/)[0] + '; return aggregateDiskPct')()

  const disks = [
    // 同一块盘挂了三个点：不去重会算三遍
    { mount: '/', block_dev: 'nvme0n1', total_bytes: 1800 * 2 ** 30, used_bytes: 685 * 2 ** 30, used_pct: 41.05 },
    { mount: '/tmp', block_dev: 'nvme0n1', total_bytes: 1800 * 2 ** 30, used_bytes: 685 * 2 ** 30, used_pct: 41.05 },
    { mount: '/var/tmp', block_dev: 'nvme0n1', total_bytes: 1800 * 2 ** 30, used_bytes: 685 * 2 ** 30, used_pct: 41.05 },
    // 一块几乎空的盘，容量很大，会把合计拉低
    { mount: '/mnt/big', block_dev: 'sda', total_bytes: 14784 * 2 ** 30, used_bytes: 0, used_pct: 0 },
    { mount: '/mnt/full', block_dev: 'sdb', total_bytes: 100 * 2 ** 30, used_bytes: 95 * 2 ** 30, used_pct: 95 },
  ]
  const pct = fn(disks)
  // 去重后：nvme0n1 685/1800 + sda 0/14784 + sdb 95/100 = 780/16684 ≈ 4.68%
  assert.ok(pct > 4 && pct < 5, `合计应在 4-5% 之间，实际 ${pct}`)
  assert.ok(pct < 95, '合计不能被单盘最大值顶替')

  const client = await readFile(join(root, 'client.js'), 'utf8')
  assert.ok(/disk_used_pct/.test(client), '总览表要读合计口径字段')
  assert.ok(/disk_worst_pct/.test(client), '最满单盘放到悬停提示里')
})

test('磁盘记录标记小分区，明细表据此过滤', async () => {
  // EFI 这类几百 MiB 的分区永远用不到 5%，列出来只是噪音。
  // 但它仍要参与合计与阈值判定，所以只标记不丢弃。
  const host = {
    read: async () => '/dev/sda1 / ext4 rw 0 0\n/dev/sda2 /boot/efi vfat rw 0 0\n',
    statfs: async (m) => (m === '/'
      // 根分区 4 GiB，EFI 512 KiB → EFI 占比 0.012%，低于 0.1%
      ? { bsize: 4096, blocks: 1048576, bfree: 400000, bavail: 350000, files: 100, ffree: 90 }
      : { bsize: 512, blocks: 1000, bfree: 900, bavail: 900, files: 0, ffree: 0 }),
  }
  const disks = await C.readDisks(host)
  assert.equal(disks.length, 2)
  const root = disks.find((d) => d.mount === '/')
  const efi = disks.find((d) => d.mount === '/boot/efi')
  assert.equal(root.minor, false, '根分区不是 minor')
  assert.equal(efi.minor, true, '占比 0.012% 的分区应标 minor')
})

/**
 * 采集与归因的单元测试。
 *
 * 重点验证可移植性：在缺 GPU、缺 Docker、缺 PSI 的机器上不能崩。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import * as C from '../src/collector.js'
import * as A from '../src/attribute.js'
import * as AL from '../src/alert.js'
import { probeLocalCapabilities } from '../src/host.js'

test('cpuDelta 正确计算各状态占比', () => {
  const prev = { user: 100, nice: 0, system: 50, idle: 850, iowait: 0, irq: 0, softirq: 0, steal: 0, guest: 0, guest_nice: 0 }
  const cur = { user: 150, nice: 0, system: 70, idle: 880, iowait: 0, irq: 0, softirq: 0, steal: 0, guest: 0, guest_nice: 0 }
  const d = C.cpuDelta(prev, cur)
  assert.ok(d, '应返回结果')
  // 总增量 100，idle 30，util = 70%
  assert.equal(d.util, 70)
  assert.equal(d.user, 50)
  assert.equal(d.system, 20)
})

test('cpuDelta 在无增量时返回 null 而不是崩', () => {
  const same = { user: 1, nice: 0, system: 1, idle: 1, iowait: 0, irq: 0, softirq: 0, steal: 0, guest: 0, guest_nice: 0 }
  assert.equal(C.cpuDelta(same, same), null)
  assert.equal(C.cpuDelta(null, same), null)
})

test('isPartition 正确区分整盘与分区', () => {
  assert.equal(C.isPartition('nvme0n1'), false, 'nvme0n1 是整盘')
  assert.equal(C.isPartition('nvme0n1p1'), true)
  assert.equal(C.isPartition('sda'), false)
  assert.equal(C.isPartition('sda1'), true)
  assert.equal(C.isPartition('mmcblk0'), false)
  assert.equal(C.isPartition('mmcblk0p1'), true)
})

test('blockDeviceName 能从分区反推整盘', () => {
  assert.equal(C.blockDeviceName('/dev/nvme0n1p2'), 'nvme0n1')
  assert.equal(C.blockDeviceName('/dev/sda1'), 'sda')
  assert.equal(C.blockDeviceName('/dev/mapper/vg-root'), 'vg-root')
})

test('cgroupUnit 正确识别容器与服务', () => {
  const cid = 'a'.repeat(64)
  assert.deepEqual(
    A.cgroupUnit(`/system.slice/docker-${cid}.scope`),
    { type: 'container', name: cid },
  )
  assert.deepEqual(
    A.cgroupUnit('/system.slice/nginx.service'),
    { type: 'service', name: 'nginx.service' },
  )
  assert.deepEqual(A.cgroupUnit('/user.slice/session-1.scope'), { type: 'scope', name: 'session-1.scope' })
  assert.deepEqual(A.cgroupUnit(null), { type: 'proc', name: 'unknown' })
})

test('attributeCpu 按 unit 聚合且忽略首见进程', () => {
  // 首次扫描的进程没有基线，不应计入
  const cur = [
    { pid: 1, comm: 'a', utime: 100, stime: 100, rss_pages: 1, num_threads: 1 },
    { pid: 2, comm: 'a', utime: 50, stime: 50, rss_pages: 1, num_threads: 1 },
  ]
  const prev = new Map([
    [A.procKey({ pid: 1 }), { pid: 1, comm: 'a', utime: 0, stime: 0 }],
    [A.procKey({ pid: 2 }), { pid: 2, comm: 'a', utime: 0, stime: 0 }],
  ])
  const cgroups = new Map([[1, '/system.slice/x.service'], [2, '/system.slice/x.service']])
  const r = A.attributeCpu(prev, cur, 1, 4, cgroups)
  assert.equal(r.units.length, 1)
  assert.equal(r.units[0].type, 'service')
  assert.equal(r.units[0].name, 'x.service')
  // (200 + 100) ticks / 100 HZ / 1s = 3 核
  assert.equal(r.units[0].cpu_cores, 3)
  assert.equal(r.units[0].proc_count, 2)
})

test('attributeCpu 不会把 pid 复用当成同一进程', () => {
  // 同一个 pid 前后是两个不同进程：starttime 不同，必须跳过而不是算出负值
  const prev = new Map([[A.procKey({ pid: 9, starttime: 100 }), { pid: 9, starttime: 100, utime: 500, stime: 500 }]])
  const cur = [{ pid: 9, starttime: 200, comm: 'b', utime: 10, stime: 10, rss_pages: 1, num_threads: 1 }]
  const r = A.attributeCpu(prev, cur, 1, 4, new Map())
  assert.equal(r.units.length, 0, 'pid 被复用时不应产生归因')
  assert.equal(r.total_cores, 0)
})

test('attribute 在无归因数据时返回空而不是崩', () => {
  const rec = { attr: {} }
  const a = AL.attribute(rec, 'cpu.util')
  assert.equal(a.units.length, 0)
  assert.equal(a.top_share_pct, null)
  assert.equal(a.single_cause, false)
})

test('attribute 计算单一主因占比', () => {
  const rec = {
    attr: {
      cpu_units: [
        { unit: 'container:web', name: 'web', type: 'container', cpu_cores: 8 },
        { unit: 'service:db', name: 'db', type: 'service', cpu_cores: 2 },
      ],
    },
  }
  const a = AL.attribute(rec, 'cpu.util')
  assert.equal(a.top_share_pct, 80)
  assert.equal(a.single_cause, true)
})

test('attribute 在多源时不硬指单一主因', () => {
  const rec = {
    attr: {
      cpu_units: [
        { unit: 'proc:a', name: 'a', type: 'proc', cpu_cores: 3 },
        { unit: 'proc:b', name: 'b', type: 'proc', cpu_cores: 3 },
        { unit: 'proc:c', name: 'c', type: 'proc', cpu_cores: 3 },
      ],
    },
  }
  const a = AL.attribute(rec, 'cpu.util')
  assert.equal(a.single_cause, false, '33% 不应算单一主因')
})

test('extractMetrics 在缺字段时跳过而不是崩', () => {
  const rec = { cpu: null, mem: null, disks: null, gpu: null, net: null, load: null, psi: null }
  const m = AL.extractMetrics(rec)
  assert.ok(Array.isArray(m))
})

test('extractMetrics 正确摊平真实结构', () => {
  const rec = {
    ncpu: 4,
    cpu: { util: 50, iowait: 1, steal: 0 },
    load: { load1: 4 },
    mem: { used_pct: 60, swap_used_pct: 0 },
    disks: [{ mount: '/', used_pct: 40, inode_pct: 3 }],
    disk_io: { sda: { util: 10, await_ms: 2 } },
    gpu: [{ index: 0, util_pct: 90, mem_used_pct: 80, temp_c: 60, power_pct: 50 }],
    net: { tcp: { retrans_pct: 0.1 } },
    psi: {},
  }
  const keys = AL.extractMetrics(rec).map(([k]) => k)
  assert.ok(keys.includes('cpu.util'))
  assert.ok(keys.includes('load.per_core'))
  assert.ok(keys.includes('disk.used_pct[/]'))
  assert.ok(keys.includes('gpu.mem_pct[0]'))
  assert.ok(keys.includes('net.retrans_pct'))
  const loadPerCore = AL.extractMetrics(rec).find(([k]) => k === 'load.per_core')
  assert.equal(loadPerCore[1], 1, '4 负载 / 4 核 = 1')
})

test('evaluate 连续 N 次才触发', () => {
  const rec = {
    ncpu: 4,
    cpu: { util: 99, iowait: 0, steal: 0 },
    mem: { used_pct: 10 },
    load: { load1: 0 },
  }
  const cfg = { alert: { for_samples: 3 }, thresholds: { 'cpu.util': { warn: 85, crit: 95 } } }
  const st = { alerts: {} }
  let fired = []
  for (let i = 0; i < 3; i += 1) {
    const r = AL.evaluate(rec, cfg, st)
    if (r.firing.length) fired = r.firing
  }
  assert.equal(fired.length, 1)
  assert.equal(fired[0].key, 'cpu.util')
  assert.equal(fired[0].level, 'critical')
})

test('evaluate 回滞带内不恢复', () => {
  const cfg = { alert: { for_samples: 1, hysteresis_pct: 5 }, thresholds: { 'cpu.util': { warn: 85, crit: 95 } } }
  const st = { alerts: {} }
  const high = { ncpu: 4, cpu: { util: 90, iowait: 0, steal: 0 }, mem: {}, load: {} }
  AL.evaluate(high, cfg, st)
  assert.equal(st.alerts['cpu.util'].state, 'firing')

  // 88 >= 85-5=80，不应恢复
  const near = { ncpu: 4, cpu: { util: 88, iowait: 0, steal: 0 }, mem: {}, load: {} }
  const r1 = AL.evaluate(near, cfg, st)
  assert.equal(r1.recovered.length, 0)

  // 79 < 80，应恢复
  const low = { ncpu: 4, cpu: { util: 79, iowait: 0, steal: 0 }, mem: {}, load: {} }
  const r2 = AL.evaluate(low, cfg, st)
  assert.equal(r2.recovered.length, 1)
  assert.equal(st.alerts['cpu.util'].state, 'ok')
})

test('rollingRetrans 在小样本时不判定', () => {
  const st = { retrans_window: [] }
  // 20 个包重传 19 个，单次 95%，但分母不足
  assert.equal(AL.rollingRetrans(st, { out_segs: 20, retrans_segs: 19 }), null)
  // 累积足够后给出合理值
  for (let i = 0; i < 10; i += 1) AL.rollingRetrans(st, { out_segs: 5000, retrans_segs: 5 })
  const v = AL.rollingRetrans(st, { out_segs: 5000, retrans_segs: 5 })
  assert.ok(v !== null && v < 1, `应接近真实值，得到 ${v}`)
})

test('thresholdFor 精确匹配优先于基础名', () => {
  const th = {
    'disk.used_pct': { warn: 85, crit: 92 },
    'disk.used_pct[/data]': { warn: 70, crit: 80 },
  }
  assert.deepEqual(AL.thresholdFor('disk.used_pct[/data]', th), { warn: 70, crit: 80 })
  assert.deepEqual(AL.thresholdFor('disk.used_pct[/]', th), { warn: 85, crit: 92 })
})

test('renderMessage 生成可读告警文本', () => {
  const firing = [{
    key: 'gpu.mem_pct[0]', level: 'critical', value: 99.5, limit: 97, ctx: { gpu: 0 },
  }]
  const attrs = {
    'gpu.mem_pct[0]': {
      units: [{ name: 'vllm', image: 'vllm:csf', value: 1 }],
      top_share_pct: 100, single_cause: true,
    },
  }
  const text = AL.renderMessage(firing, attrs, 'web01')
  assert.ok(text.includes('web01'))
  assert.ok(text.includes('GPU 显存'))
  assert.ok(text.includes('vllm'))
  assert.ok(text.length < 1800, '微信单条上限 1800 字符')
})

/**
 * 假主机：按路径返回固定的 /proc 内容。
 *
 * 这些测试原先读真实 /proc 和真实 nvidia-smi，在本机通过、在 CI 的容器
 * 里行为不同（挂载点、进程数、有没有 GPU 都不一样），导致 CI 红而本地绿。
 * 采集逻辑的输入是文本，所以给固定文本就够，也更稳定。
 */
function fakeHost({ files = {}, mounts = '', nvidia = null } = {}) {
  return {
    kind: 'local',
    read: async (p) => files[p] ?? null,
    exec: async (argv) => {
      if (argv[0] === 'nvidia-smi' && nvidia) return nvidia
      return null
    },
    listDir: async (p) => (p === '/proc' ? Object.keys(files)
      .filter((k) => k.startsWith('/proc/') && k.endsWith('/stat'))
      .map((k) => k.split('/')[2]) : null),
    statfs: async (mount) => (mount === '/' ? { bsize: 4096, blocks: 1000, bfree: 400, bavail: 350, files: 100, ffree: 90 } : null),
  }
}

test('probeLocalCapabilities 在没有 GPU 与 Docker 时也能返回结构', async () => {
  // 真实探测依赖宿主机，这里只验证返回值形状：调用方按字段名读，
  // 缺字段会让阈值初始化和看板崩掉。
  const cap = await probeLocalCapabilities()
  assert.equal(typeof cap.nvidia, 'boolean')
  assert.equal(typeof cap.docker, 'boolean')
  assert.equal(typeof cap.ncpu, 'number')
  assert.equal(typeof cap.mem_total_bytes, 'number')
  assert.equal(typeof cap.can_pss, 'boolean')
})

test('readDisks 解析固定 mounts 并算出使用率', async () => {
  const host = fakeHost({ files: { '/proc/mounts': '/dev/sda1 / ext4 rw 0 0\ntmpfs /dev/shm tmpfs rw 0 0\n' } })
  const disks = await C.readDisks(host)
  assert.equal(disks.length, 1, 'tmpfs 应被过滤')
  assert.equal(disks[0].mount, '/')
  assert.equal(disks[0].block_dev, 'sda')
  // (1000 - 400) / ((1000 - 400) + 350) = 63.16%
  assert.equal(disks[0].used_pct, 63.16)
  assert.equal(disks[0].inode_pct, 10)
})

test('readDisks 在 statfs 失败时跳过该挂载点而不是崩', async () => {
  const host = {
    read: async () => '/dev/sda1 / ext4 rw 0 0\n',
    statfs: async () => null,
  }
  assert.deepEqual(await C.readDisks(host), [])
})

test('readGpus 在没有 nvidia-smi 时返回空数组', async () => {
  assert.deepEqual(await C.readGpus(fakeHost()), [])
})

test('readGpus 解析 nvidia-smi 输出', async () => {
  const csv = '0, GPU-abc, NVIDIA RTX 6000, 80, 90000, 97887, 65, 400.0, 600.0\n'
  const gpus = await C.readGpus(fakeHost({ nvidia: csv }))
  assert.equal(gpus.length, 1)
  assert.equal(gpus[0].index, 0)
  assert.equal(gpus[0].util_pct, 80)
  assert.equal(gpus[0].mem_used_pct, 91.94)
  assert.equal(gpus[0].power_pct, 66.67)
})

test('readMemInfo 用固定 meminfo 算出使用率', async () => {
  const meminfo = [
    'MemTotal:       1000000 kB',
    'MemAvailable:    400000 kB',
    'SwapTotal:            0 kB',
    'SwapFree:             0 kB',
  ].join('\n')
  const mem = await C.readMemInfo(fakeHost({ files: { '/proc/meminfo': meminfo } }))
  assert.equal(mem.total, 1000000 * 1024)
  assert.equal(mem.used_pct, 60)
  assert.equal(mem.swap_used_pct, null)
})

test('attributeMemory 每个 unit 都带 pids', async () => {
  // 早期版本只给 CPU/GPU 归因收集了 pids，内存表因此显示「—」
  const procs = [
    { pid: 101, comm: 'svc', utime: 0, stime: 0, rss_pages: 100, num_threads: 1 },
    { pid: 102, comm: 'svc', utime: 0, stime: 0, rss_pages: 100, num_threads: 1 },
  ]
  const cgroups = new Map([[101, '/system.slice/svc.service'], [102, '/system.slice/svc.service']])
  const units = await A.attributeMemory(fakeHost(), procs, cgroups, { pss: false })
  assert.equal(units.length, 1)
  assert.ok(Array.isArray(units[0].pids), 'pids 必须是数组')
  assert.deepEqual(units[0].pids, [101, 102], '应包含两个进程的 pid')
})

test('attributeMemory 容器 unit 也带 pids', async () => {
  const cid = 'b'.repeat(64)
  const cg = `/system.slice/docker-${cid}.scope`
  const procs = [{ pid: 201, comm: 'py', utime: 0, stime: 0, rss_pages: 100, num_threads: 1 }]
  const units = await A.attributeMemory(fakeHost(), procs, new Map([[201, cg]]), { pss: false })
  assert.equal(units.length, 1)
  assert.equal(units[0].type, 'container')
  assert.deepEqual(units[0].pids, [201])
})

test('attributeCpu 挑出主进程：父进程不在组内的那个', () => {
  // 模拟 vLLM 的进程树：32734 是入口，其余都是它的后代
  const prev = new Map()
  const cur = [
    { pid: 32734, comm: 'python', ppid: 32710, utime: 100, stime: 0, rss_pages: 1, num_threads: 1 },
    { pid: 37194, comm: 'Engine', ppid: 32734, utime: 50, stime: 0, rss_pages: 1, num_threads: 1 },
    { pid: 37685, comm: 'Worker', ppid: 37194, utime: 20, stime: 0, rss_pages: 1, num_threads: 1 },
  ]
  for (const p of cur) prev.set(A.procKey(p), { ...p, utime: 0, stime: 0 })
  const cgroups = new Map(cur.map((p) => [p.pid, '/system.slice/docker-' + 'a'.repeat(64) + '.scope']))
  const r = A.attributeCpu(prev, cur, 1, 4, cgroups)
  assert.equal(r.units.length, 1)
  assert.equal(r.units[0].main_pid, 32734, '入口进程的 ppid 不在组内')
  assert.equal(r.units[0].pids.length, 3, 'pids 仍保留全部')
})

test('attributeCpu 组内没有根时退化取第一个', () => {
  // 极端情况：所有进程的 ppid 都在组内（环形或数据异常）
  const prev = new Map()
  const cur = [
    { pid: 10, comm: 'a', ppid: 11, utime: 10, stime: 0, rss_pages: 1, num_threads: 1 },
    { pid: 11, comm: 'a', ppid: 10, utime: 10, stime: 0, rss_pages: 1, num_threads: 1 },
  ]
  for (const p of cur) prev.set(A.procKey(p), { ...p, utime: 0, stime: 0 })
  const cgroups = new Map([[10, '/system.slice/x.service'], [11, '/system.slice/x.service']])
  const r = A.attributeCpu(prev, cur, 1, 4, cgroups)
  assert.ok(r.units[0].main_pid !== null && r.units[0].main_pid !== undefined, '应退化取一个，而不是 null')
})

test('attributeMemory 也给出 main_pid', async () => {
  const procs = [
    { pid: 100, comm: 'svc', ppid: 1, utime: 0, stime: 0, rss_pages: 10, num_threads: 1 },
    { pid: 101, comm: 'svc', ppid: 100, utime: 0, stime: 0, rss_pages: 10, num_threads: 1 },
  ]
  const cgroups = new Map([[100, '/system.slice/svc.service'], [101, '/system.slice/svc.service']])
  const units = await A.attributeMemory(fakeHost(), procs, cgroups, { pss: false })
  assert.equal(units[0].main_pid, 100, 'ppid=1 不在组内，100 是主进程')
})

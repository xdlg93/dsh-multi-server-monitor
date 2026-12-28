/**
 * 远端快照回放测试。
 *
 * 所有样本都按 remote-probe.sh 的输出格式合成，不连真实机器：
 * 重点是回放出的记录必须用远端 META 时间戳和差值，且坏快照只被跳过、不抛错。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import * as R from '../src/remote-parse.js'
import { replayRemoteSnapshots } from '../src/remote-replay.js'
import { SshHost } from '../src/ssh-host.js'

const CID = 'a'.repeat(64)
const BASE_TS = 1700000000000

function makeSnapshot({
  ts,
  cpu = [1000, 0, 500, 8000, 100, 0, 0, 0, 0, 0],
  procTicks = 100,
  serviceTicks = 500,
  memAvail = 800000000,
  disk = { reads: 100, rsec: 1000, writes: 200, wsec: 2000, ioMs: 150 },
  net = { ethRx: 5000, ethRxPk: 50, ethTx: 8000, ethTxPk: 80 },
  outSegs = 2000,
  retransSegs = 3,
  currEstab = 42,
  psiAvg = '1.50',
} = {}) {
  return `===META===
${ts}
4
1056342704
1
1
1
1
===CPU===
cpu  ${cpu.join(' ')}
===LOAD===
3.31 2.19 1.92 5/9421 1191394
===PSI===
some avg10=${psiAvg} avg60=0.00 avg300=0.00 total=724653631
full avg10=0.00 avg60=0.00 avg300=0.00 total=0
@@
some avg10=2.50 avg60=0.00 avg300=0.00 total=36794
@@
some avg10=3.50 avg60=0.00 avg300=0.00 total=148951292
===MEM===
MemTotal:       1056342704 kB
MemAvailable:    ${memAvail} kB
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
   8       0 nvme0n1 ${disk.reads} 0 ${disk.rsec} 50 ${disk.writes} 0 ${disk.wsec} 100 0 ${disk.ioMs} 200
   8       1 nvme0n1p1 10 0 50 1 20 0 80 2 0 3 4
===NETDEV===
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0
  eth0: ${net.ethRx} ${net.ethRxPk} 0 0 0 0 0 0 ${net.ethTx} ${net.ethTxPk} 0 0 0 0 0 0
===SNMP===
Tcp: InSegs OutSegs RetransSegs CurrEstab
Tcp: 1000 ${outSegs} ${retransSegs} ${currEstab}
===PROCS===
37685|46932|VLLM::Worker_TP|37194|${procTicks}|200|container:${CID}
100|296|nginx|1|${serviceTicks}|100|service:nginx.service
300|400|bash|1|50|10|proc:bash
===CGROUPS===
${CID}|511649792000|2780237824
===GPU===
0, GPU-aaa, NVIDIA RTX, 80, 90000, 97887, 65, 400.0, 600.0
@@
GPU-aaa, 37685, 90000
===DOCKER===
${CID}|vllm-ds41-csf|vllm:csf|Up 7 days
`
}

const snap1 = () => makeSnapshot({ ts: BASE_TS })
const snap2 = () => makeSnapshot({
  ts: BASE_TS + 1000,
  cpu: [1100, 0, 550, 8250, 100, 0, 0, 0, 0, 0],
  procTicks: 150,
  serviceTicks: 600,
  memAvail: 790000000,
  disk: { reads: 150, rsec: 1100, writes: 230, wsec: 2200, ioMs: 230 },
  net: { ethRx: 6500, ethRxPk: 60, ethTx: 10000, ethTxPk: 100 },
  outSegs: 2500,
  retransSegs: 5,
  currEstab: 44,
  psiAvg: '2.00',
})
const snap3 = () => makeSnapshot({
  ts: BASE_TS + 3500,
  cpu: [1300, 0, 650, 8650, 100, 0, 0, 0, 0, 0],
  procTicks: 250,
  serviceTicks: 850,
  memAvail: 780000000,
  disk: { reads: 350, rsec: 1500, writes: 330, wsec: 2700, ioMs: 480 },
  net: { ethRx: 8000, ethRxPk: 70, ethTx: 12000, ethTxPk: 120 },
  outSegs: 2700,
  retransSegs: 5,
  currEstab: 45,
})

test('第一份快照只作基线，后续快照用远端 META 时间戳出记录', async () => {
  const single = await replayRemoteSnapshots([snap1()], { host: 'web01' })
  assert.deepEqual(single.records, [])
  assert.deepEqual(single.errors, [])

  const { records, errors } = await replayRemoteSnapshots(
    [snap1(), snap2(), snap3()],
    { host: 'web01' },
  )
  assert.equal(errors.length, 0)
  assert.equal(records.length, 2)

  assert.equal(records[0].ts_ms, BASE_TS + 1000)
  assert.equal(records[0].ts, new Date(BASE_TS + 1000).toISOString())
  assert.equal(records[0].host, 'web01')
  assert.equal(records[0].host_kind, 'ssh')
  assert.equal(records[0].elapsed, 1)
  assert.equal(records[0].ncpu, 4)

  assert.equal(records[1].ts_ms, BASE_TS + 3500)
  assert.equal(records[1].elapsed, 2.5)
  assert.notEqual(records[0].ts_ms, Date.now())
})

test('CPU 差分与归因按远端时间窗口计算', async () => {
  const { records } = await replayRemoteSnapshots(
    [snap1(), snap2(), snap3()],
    { host: 'web01' },
  )
  assert.deepEqual(records[0].cpu, {
    util: 37.5,
    user: 25,
    system: 12.5,
    iowait: 0,
    steal: 0,
  })
  assert.equal(records[1].cpu.util, 42.86)

  const container = records[0].attr.cpu_units.find((u) => u.unit === `container:${CID}`)
  assert.ok(container, '容器进程应按 unit 归并')
  assert.equal(container.name, 'vllm-ds41-csf', '容器 id 应换成可读名字')
  assert.equal(container.cpu_cores, 0.5, '50 ticks / 100 HZ / 1s')
  const nginx = records[0].attr.cpu_units.find((u) => u.unit === 'service:nginx.service')
  assert.equal(nginx.cpu_cores, 1, '100 ticks / 100 HZ / 1s')
  assert.equal(nginx.main_pid, 100)
})

test('磁盘 IO、网络与 TCP 差分使用远端 elapsed', async () => {
  const { records } = await replayRemoteSnapshots(
    [snap1(), snap2(), snap3()],
    { host: 'web01' },
  )
  const [first, second] = records

  assert.deepEqual(first.disk_io.nvme0n1, {
    read_bps: 51200,
    write_bps: 102400,
    iops: 80,
    await_ms: 1,
    util: 8,
  })
  assert.equal(second.disk_io.nvme0n1.read_bps, 81920)
  assert.equal(second.disk_io.nvme0n1.write_bps, 102400)
  assert.equal(second.disk_io.nvme0n1.iops, 120)
  assert.equal(second.disk_io.nvme0n1.util, 10)

  assert.equal(first.net.eth0.rx_bps, 1500)
  assert.equal(first.net.eth0.tx_bps, 2000)
  assert.equal(first.net.eth0.rx_pps, 10)
  assert.equal(first.net.eth0.tx_pps, 20)
  assert.equal(first.net.lo, undefined, 'lo 不进入物理网卡')
  assert.equal(first.net_virtual.lo, undefined, 'lo 也不进入虚拟网卡')
  assert.equal(second.net.eth0.rx_bps, 600)
  assert.equal(second.net.eth0.tx_bps, 800)

  assert.deepEqual(first.net.tcp, {
    out_segs: 500,
    retrans_segs: 2,
    curr_estab: 44,
  })
})

test('回放记录具备 Sampler.sample 的完整字段与能力信息', async () => {
  const { records } = await replayRemoteSnapshots(
    [snap1(), snap2()],
    { host: 'web01' },
  )
  const rec = records[0]
  assert.deepEqual(Object.keys(rec).sort(), [
    'attr', 'capabilities', 'containers', 'cpu', 'disk_io', 'disks', 'elapsed',
    'gpu', 'host', 'host_kind', 'load', 'mem', 'ncpu', 'net', 'net_virtual',
    'psi', 'raid', 'ts', 'ts_ms',
  ])
  assert.deepEqual(Object.keys(rec.attr).sort(), [
    'cpu_total_cores', 'cpu_units', 'gpu_units', 'mem_units', 'top_procs',
  ])

  assert.equal(rec.load.load1, 3.31)
  assert.equal(rec.psi.cpu.avg10, 2)
  assert.equal(rec.mem.avail, 790000000 * 1024)
  assert.equal(rec.mem.used_pct, 25.21)
  assert.equal(rec.disks.length, 2)
  assert.equal(rec.disks[0].mount, '/')
  assert.equal(rec.gpu.length, 1)
  assert.equal(rec.gpu[0].mem_used_pct, 91.94)
  assert.equal(rec.containers.length, 1)
  assert.deepEqual(rec.containers[0], {
    name: 'vllm-ds41-csf',
    image: 'vllm:csf',
    status: 'Up 7 days',
  })
  assert.equal(rec.raid, null)

  const memUnit = rec.attr.mem_units.find((u) => u.unit === `container:${CID}`)
  assert.equal(memUnit.source, 'cgroup')
  assert.equal(memUnit.mem_bytes, 511649792000 - 2780237824)
  const gpuUnit = rec.attr.gpu_units.find((u) => u.unit === `container:${CID}`)
  assert.equal(gpuUnit.name, 'vllm-ds41-csf')
  assert.equal(gpuUnit.gpu_mem_mb, 90000)

  assert.deepEqual(rec.capabilities, {
    nvidia: true,
    docker: true,
    vnstat: { available: false, version: null, interfaces: [], default_interface: '' },
    cgroup_v2: true,
    psi: true,
    ncpu: 4,
    mem_total_bytes: 1056342704 * 1024,
    platform: 'linux',
    can_pss: false,
  })
})

test('也接受已解析快照对象作为输入', async () => {
  const parsedBase = R.parseRemoteSnapshot(snap1())
  const parsedNext = R.parseRemoteSnapshot(snap2())
  const { records, errors } = await replayRemoteSnapshots(
    [parsedBase, parsedNext],
    { host: 'web01' },
  )
  assert.equal(errors.length, 0)
  assert.equal(records.length, 1)
  assert.equal(records[0].ts_ms, BASE_TS + 1000)

  const { caps: _bc, ...baseSnap } = parsedBase
  const { caps: _nc, ...nextSnap } = parsedNext
  const stripped = await replayRemoteSnapshots([baseSnap, nextSnap], { host: 'web01' })
  assert.equal(stripped.errors.length, 0)
  assert.equal(stripped.records.length, 1)
  assert.equal(stripped.records[0].ts_ms, BASE_TS + 1000)
})

test('重复、倒退、无效快照被跳过并报错，不抛异常也不污染基线', async () => {
  const invalidMeta = makeSnapshot({ ts: 'not-a-number' })
  const { records, errors } = await replayRemoteSnapshots([
    snap1(),
    'not a snapshot',
    snap1(),
    makeSnapshot({ ts: BASE_TS - 500 }),
    null,
    invalidMeta,
    snap2(),
  ], { host: 'web01' })

  assert.equal(records.length, 1, '只有最后一次有效递进产出记录')
  assert.equal(records[0].ts_ms, BASE_TS + 1000)
  assert.equal(records[0].elapsed, 1)
  assert.deepEqual(errors.map((e) => e.index), [1, 2, 3, 4, 5])
  assert.match(errors[0].reason, /META/)
  assert.match(errors[1].reason, /重复/)
  assert.match(errors[2].reason, /倒退/)
  assert.match(errors[4].reason, /时间戳无效/)

  const allBad = await replayRemoteSnapshots(['x', null, {}], { host: 'web01' })
  assert.deepEqual(allBad.records, [])
  assert.equal(allBad.errors.length, 3)

  const notArray = await replayRemoteSnapshots(null)
  assert.deepEqual(notArray.records, [])
  assert.equal(notArray.errors.length, 1)
})

test('parseRemoteSnapshot 返回与 SshHost 兼容的 snap 形状和 caps', async () => {
  const parsed = R.parseRemoteSnapshot(snap1(), { now: 123 })
  assert.ok(parsed)
  assert.equal(parsed.at, 123)
  assert.equal(parsed.meta.ts_ms, BASE_TS)
  assert.equal(parsed.meta.ncpu, 4)
  assert.equal(parsed.cpu.user, 1000)
  assert.equal(parsed.load.load1, 3.31)
  assert.equal(parsed.psi.cpu.avg10, 1.5)
  assert.equal(parsed.mem.total, 1056342704 * 1024)
  assert.equal(typeof parsed.mounts, 'string')
  assert.equal(parsed.df.get('/').files, 117178368)
  assert.ok(parsed.diskstats.includes('nvme0n1'))
  assert.ok(parsed.netdev.includes('eth0:'))
  assert.ok(parsed.snmp.includes('Tcp:'))
  assert.equal(parsed.procs.length, 3)
  assert.equal(parsed.cgroups.get(CID).memory_used, 511649792000 - 2780237824)
  assert.equal(parsed.gpu.gpus.length, 1)
  assert.equal(parsed.docker[0].name, 'vllm-ds41-csf')
  assert.equal(parsed.caps.ncpu, 4)
  assert.equal(parsed.caps.platform, 'linux')
  assert.equal(parsed.caps.can_pss, false)

  assert.equal(R.parseRemoteSnapshot(''), null)
  assert.equal(R.parseRemoteSnapshot('===CPU===\ncpu 1 2 3 4 0 0 0 0 0 0'), null)
  assert.equal(R.parseRemoteSnapshot(null), null)

  // SshHost 用这份 snap 提供 statfs 等零星读取
  const host = new SshHost('web01', { host: 'example.invalid', port: 22 })
  host.snap = parsed
  host.caps = parsed.caps
  const st = await host.statfs('/')
  assert.equal(st.files, 117178368)
})

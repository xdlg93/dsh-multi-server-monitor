/**
 * 远端 spool 同步测试。
 *
 * 用本地 shell 模拟远端 SSH 执行，真实走 list/fetch 脚本和 replay 链路；
 * 重点验证游标、跨批基线、增量导入和幂等（重复同步不重复导入）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import { gzipSync } from 'node:zlib'

import { syncRemoteSpool, loadSyncState } from '../src/remote-spool.js'

const execFileAsync = promisify(execFile)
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
some avg10=1.50 avg60=0.00 avg300=0.00 total=724653631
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
===DF===
D|/|/dev/nvme0n1p2|1888559353856|735773630464|1056776691712
D|/dev/shm|tmpfs|540847464448|149938176|540697526272
I|/|117178368|113410624
===DISKSTATS===
   8       0 nvme0n1 ${disk.reads} 0 ${disk.rsec} 50 ${disk.writes} 0 ${disk.wsec} 100 0 ${disk.ioMs} 200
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

function snapshotName(ts) {
  return 'snap-' + new Date(ts).toISOString().replace(/[-:.]/g, '') + '.txt.gz'
}

function makeHost() {
  const host = {
    name: 'web01',
    lastError: null,
    async exec(argv, timeoutMs = 30000) {
      try {
        const { stdout } = await execFileAsync(argv[0], argv.slice(1), {
          timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024,
        })
        return stdout
      } catch (e) {
        host.lastError = String(e?.message || e)
        return null
      }
    },
  }
  return host
}

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'spool-test-'))
  const spoolDir = join(root, 'spool')
  const dataDir = join(root, 'data')
  await mkdir(spoolDir, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  return { root, spoolDir, dataDir }
}

async function writeSnap(spoolDir, snap) {
  const ts = Number(snap.match(/===META===\n(\d+)/)[1])
  const buf = gzipSync(Buffer.from(snap, 'utf8'))
  await writeFile(join(spoolDir, snapshotName(ts)), buf)
}

test('远端 spool 按批回放、保存游标、增量导入且重复同步不重复', async () => {
  const { root, spoolDir, dataDir } = await setup()
  try {
    const s1 = makeSnapshot({ ts: BASE_TS })
    const s2 = makeSnapshot({
      ts: BASE_TS + 1000,
      cpu: [1100, 0, 550, 8250, 100, 0, 0, 0, 0, 0],
      procTicks: 150, serviceTicks: 600, memAvail: 790000000,
      disk: { reads: 150, rsec: 1100, writes: 230, wsec: 2200, ioMs: 230 },
      net: { ethRx: 6500, ethRxPk: 60, ethTx: 10000, ethTxPk: 100 },
      outSegs: 2500, retransSegs: 5, currEstab: 44,
    })
    const s3 = makeSnapshot({
      ts: BASE_TS + 3500,
      cpu: [1300, 0, 650, 8650, 100, 0, 0, 0, 0, 0],
      procTicks: 250, serviceTicks: 850, memAvail: 780000000,
      disk: { reads: 350, rsec: 1500, writes: 330, wsec: 2700, ioMs: 480 },
      net: { ethRx: 8000, ethRxPk: 70, ethTx: 12000, ethTxPk: 120 },
      outSegs: 2700, retransSegs: 5, currEstab: 45,
    })
    for (const snap of [s1, s2, s3]) await writeSnap(spoolDir, snap)

    const host = makeHost()
    const records = []
    const summary = await syncRemoteSpool({
      host, hostName: 'web01', dataDir, spoolDir, batchSize: 2,
      onBatch: async (batch) => { records.push(...batch) },
    })
    assert.equal(summary.files, 3)
    assert.equal(summary.records, 2)
    assert.equal(summary.errors, 0)
    assert.equal(records.length, 2)
    assert.equal(records[0].ts_ms, BASE_TS + 1000)
    assert.equal(records[1].ts_ms, BASE_TS + 3500)
    assert.equal(records[0].host, 'web01')
    assert.equal(records[0].cpu.util, 37.5)
    assert.equal(records[1].elapsed, 2.5)

    const st = await loadSyncState(dataDir)
    assert.equal(st.last_snapshot, snapshotName(BASE_TS + 3500))
    assert.equal(st.last_snapshot_ts_ms, BASE_TS + 3500)

    const again = await syncRemoteSpool({
      host, hostName: 'web01', dataDir, spoolDir, batchSize: 2,
      onBatch: async () => { throw new Error('重复同步不应回调') },
    })
    assert.equal(again.files, 0)
    assert.equal(again.records, 0)

    const s4 = makeSnapshot({ ts: BASE_TS + 5000, procTicks: 300, serviceTicks: 900 })
    await writeSnap(spoolDir, s4)
    const incremental = []
    const third = await syncRemoteSpool({
      host, hostName: 'web01', dataDir, spoolDir, batchSize: 2,
      onBatch: async (batch) => { incremental.push(...batch) },
    })
    assert.equal(third.files, 1)
    assert.equal(third.records, 1)
    assert.equal(incremental[0].ts_ms, BASE_TS + 5000)
    assert.equal(incremental[0].elapsed, 1.5)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('sinceTs 从指定时间点前一份快照开始作基线，只回放之后的数据', async () => {
  const { root, spoolDir, dataDir } = await setup()
  try {
    const snaps = [
      makeSnapshot({ ts: BASE_TS }),
      makeSnapshot({ ts: BASE_TS + 1000, procTicks: 120 }),
      makeSnapshot({ ts: BASE_TS + 2000, procTicks: 150 }),
      makeSnapshot({ ts: BASE_TS + 3000, procTicks: 180 }),
    ]
    for (const snap of snaps) await writeSnap(spoolDir, snap)

    const records = []
    const summary = await syncRemoteSpool({
      host: makeHost(), hostName: 'web01', dataDir, spoolDir, sinceTs: BASE_TS + 2000,
      onBatch: async (batch) => { records.push(...batch) },
    })
    // 前一份 (BASE_TS+1000) 作基线，随后产出 +2000 和 +3000 两条记录
    assert.equal(summary.files, 3)
    assert.equal(summary.records, 2)
    assert.deepEqual(records.map((r) => r.ts_ms), [BASE_TS + 2000, BASE_TS + 3000])
    assert.equal(records[0].elapsed, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

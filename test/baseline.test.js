/**
 * 基线推荐测试：分位数、三类语义规则、边界保护、状态机。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { localDay } from '../src/day.js'

import {
  percentile, summarize, recommend, computeBaseline, RULES, maxSamplingGap,
  BASELINE_MIN_HOURS, BASELINE_MIN_SAMPLES,
} from '../src/baseline.js'

test('percentile 与 numpy 默认口径一致', () => {
  const v = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
  assert.equal(percentile(v, 50), 5.5)
  assert.equal(percentile(v, 0), 1)
  assert.equal(percentile(v, 100), 10)
  assert.equal(percentile([], 50), null)
  assert.equal(percentile([7], 99), 7)
})

test('summarize 给出完整分位', () => {
  const v = Array.from({ length: 1000 }, (_, i) => i)
  const s = summarize(v)
  assert.equal(s.n, 1000)
  assert.equal(s.min, 0)
  assert.equal(s.max, 999)
  assert.ok(s.p50 > 490 && s.p50 < 510)
  assert.ok(s.p99 > 980)
})

test('summarize 过滤 null 与非数值', () => {
  const s = summarize([1, null, 3, undefined, NaN, 5])
  assert.equal(s.n, 3)
  assert.equal(s.min, 1)
  assert.equal(s.max, 5)
  assert.equal(summarize([]), null)
})

test('satur 类：峰值高时阈值跟着抬高，但有上限', () => {
  // 内存平时 90%，峰值 95%
  const r = recommend('mem.used_pct', summarize(Array(10).fill(85).concat([88, 90, 92, 95])))
  assert.ok(r, '应给出推荐')
  assert.ok(r.warn > 95, 'warn 应高于峰值')
  assert.ok(r.crit >= r.warn, 'crit 不能低于 warn')
  assert.ok(r.crit <= RULES['mem.used_pct'].ceil, 'crit 不能超过上限')
})

test('satur 类：基线很低时用地板，不会定得过松', () => {
  // CPU 平时只有 2%
  const r = recommend('cpu.util', summarize([1, 2, 2, 3, 1, 2, 2, 3, 1, 2, 2, 3]))
  assert.equal(r.warn, RULES['cpu.util'].floor, '应落在地板 60')
  assert.ok(r.crit > r.warn)
})

test('satur 类：峰值超过上限时被压到 ceil', () => {
  // 显存 99.9%
  const r = recommend('gpu.mem_pct', summarize(Array(8).fill(98).concat([99, 99.5, 99.9])))
  assert.ok(r.warn <= RULES['gpu.mem_pct'].ceil)
  assert.ok(r.crit <= RULES['gpu.mem_pct'].ceil)
  assert.ok(r.crit >= r.warn, 'crit 不能低于 warn')
})

test('util 类：用峰值而不是 P95，避免空闲机器算出永不触发的阈值', () => {
  // GPU 绝大多数时间 0%，偶尔冲 100%。
  // 若用 P95 推阈值会得到 0，等于永不告警；用峰值则贴近 100。
  const values = [...Array(99).fill(0), 100]
  const r = recommend('gpu.util', summarize(values))
  const st = summarize(values)
  assert.ok(st.p95 === 0, '这个样本的 P95 确实是 0')
  assert.ok(r.warn >= 90, `应贴近峰值而不是 P95，得到 ${r.warn}`)
  assert.ok(r.crit >= r.warn)
})

test('util 类：峰值低于地板时落到地板', () => {
  // GPU 全程只用到 30%
  const values = Array(100).fill(30)
  const r = recommend('gpu.util', summarize(values))
  assert.equal(r.warn, RULES['gpu.util'].floor, '峰值 30 低于地板 90，按地板')
  assert.ok(r.crit >= r.warn)
})

test('util 类：持续高位时阈值贴近峰值', () => {
  const values = Array(100).fill(99)
  const r = recommend('gpu.util', summarize(values))
  assert.ok(r.warn >= 95, `持续 99% 时 warn 应接近峰值，得到 ${r.warn}`)
  assert.ok(r.crit >= r.warn)
})

test('fault 类：基线为 0 时由地板决定', () => {
  const r = recommend('net.retrans_pct', summarize(Array(100).fill(0)))
  assert.equal(r.warn, RULES['net.retrans_pct'].floor)
  assert.ok(r.crit > r.warn)
})

test('fault 类：基线有值时按倍数放大', () => {
  const r = recommend('cpu.iowait', summarize(Array(8).fill(5).concat([6, 7, 8, 20])))
  assert.ok(r.warn >= RULES['cpu.iowait'].floor)
  assert.ok(r.crit > r.warn)
})

test('磁盘类用绝对阈值，不随分位数漂移', () => {
  const low = recommend('disk.used_pct', summarize(Array(10).fill(1).concat([2, 3])))
  const high = recommend('disk.used_pct', summarize(Array(10).fill(70).concat([75, 80])))
  assert.deepEqual({ w: low.warn, c: low.crit }, { w: high.warn, c: high.crit },
    '磁盘只涨不跌，阈值不应随当前使用率变化')
})

test('所有规则的推荐值都满足 crit >= warn 且在 [floor, ceil] 内', () => {
  const cases = [
    Array(100).fill(0),          // 全 0
    Array(100).fill(50),         // 中间
    Array(100).fill(99),         // 贴顶
    [...Array(99).fill(0), 100], // 偶发峰值
    Array.from({ length: 100 }, (_, i) => i), // 线性
  ]
  for (const [key, rule] of Object.entries(RULES)) {
    for (const values of cases) {
      const r = recommend(key, summarize(values))
      if (!r) continue
      assert.ok(r.crit >= r.warn, `${key} 在 ${values[0]} 场景下 crit(${r.crit}) < warn(${r.warn})`)
      assert.ok(r.warn >= rule.floor - 0.01, `${key} warn ${r.warn} 低于地板 ${rule.floor}`)
      assert.ok(r.warn <= rule.ceil + 0.01, `${key} warn ${r.warn} 高于上限 ${rule.ceil}`)
    }
  }
})

test('样本不足时不给推荐', () => {
  assert.equal(recommend('cpu.util', summarize([1, 2, 3])), null, '少于 10 个样本不推荐')
  assert.equal(recommend('unknown.metric', summarize(Array(100).fill(5))), null, '未知指标不推荐')
})

// ---------------- computeBaseline ----------------

async function makeDir(records) {
  const dir = await mkdtemp(join(tmpdir(), 'baseline-test-'))
  await mkdir(join(dir, 'metrics'), { recursive: true })
  const byDay = new Map()
  for (const r of records) {
    // 文件名必须用本地日期，与采集器一致；用 UTC 日期在东八区会挑不到文件
    const day = localDay(new Date(r.ts_ms))
    if (!byDay.has(day)) byDay.set(day, [])
    byDay.get(day).push(r)
  }
  for (const [day, rows] of byDay) {
    await writeFile(
      join(dir, 'metrics', `metrics-${day}.jsonl`),
      rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8',
    )
  }
  return dir
}

function rec(tsMs, cpuUtil, memUsed) {
  return {
    ts_ms: tsMs,
    ncpu: 4,
    cpu: { util: cpuUtil, iowait: 0, steal: 0 },
    load: { load1: 1 },
    mem: { used_pct: memUsed, swap_used_pct: 0 },
    psi: { memory: { avg10: 0 }, io: { avg10: 0 } },
    net: { tcp: { retrans_pct: 0 } },
    gpu: [],
    disks: [{ mount: '/', block_dev: 'sda', used_pct: 40, inode_pct: 3, total_bytes: 100, used_bytes: 40 }],
    disk_io: {},
  }
}

test('基线期未满时 ready=false 并给出进度', async () => {
  const now = Date.UTC(2026, 11, 2, 12, 0, 0)
  const startAt = now - 100 * 60000
  const records = Array.from({ length: 100 }, (_, i) => rec(startAt + i * 60000, 10, 20))
  const dir = await makeDir(records)
  try {
    const b = await computeBaseline({ dataDir: dir, now, startAt })
    assert.equal(b.ready, false)
    assert.ok(b.reason.includes('还需采集'), b.reason)
    assert.ok(b.span_hours < BASELINE_MIN_HOURS)
    assert.ok(b.progress_pct > 0 && b.progress_pct < 100, `进度应在 0-100，得到 ${b.progress_pct}`)
    assert.ok(b.end_at, '应给出预计完成时间')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('基线期满 24 小时且覆盖率足够时 ready=true', async () => {
  const now = Date.UTC(2026, 11, 2, 12, 0, 0)
  const startAt = now - 25 * 3600000
  // 25 小时，每 60 秒一条 = 1500 条
  const records = Array.from({ length: 1500 }, (_, i) => rec(startAt + i * 60000, 10, 20))
  const dir = await makeDir(records)
  try {
    const b = await computeBaseline({ dataDir: dir, now, startAt, intervalSeconds: 60 })
    assert.equal(b.ready, true, b.reason)
    assert.ok(b.samples >= BASELINE_MIN_SAMPLES)
    assert.ok(b.coverage_pct >= 80, `覆盖率应达标，得到 ${b.coverage_pct}`)
    assert.ok(Object.keys(b.recommendations).length > 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('computeBaseline 标出与当前阈值不同的项', async () => {
  const now = Date.UTC(2026, 11, 2, 12, 0, 0)
  const records = Array.from({ length: 800 }, (_, i) => rec(now - (800 - i) * 120000, 2, 20))
  const dir = await makeDir(records)
  try {
    const b = await computeBaseline({
      dataDir: dir,
      now,
      currentThresholds: { 'cpu.util': { warn: 85, crit: 95 } },
    })
    const cpu = b.recommendations['cpu.util']
    assert.ok(cpu, '应有 cpu.util 推荐')
    assert.equal(cpu.changed, true, '推荐值 60 与当前 85 不同')
    assert.deepEqual(cpu.current, { warn: 85, crit: 95 })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('无数据目录时不崩', async () => {
  const b = await computeBaseline({ dataDir: '/nonexistent/xyz', now: Date.now() })
  assert.equal(b.ready, false)
  assert.equal(b.samples, 0)
  assert.deepEqual(b.recommendations, {})
})

test('坏行被跳过', async () => {
  const now = Date.UTC(2026, 11, 2, 12, 0, 0)
  const dir = await mkdtemp(join(tmpdir(), 'baseline-bad-'))
  await mkdir(join(dir, 'metrics'), { recursive: true })
  const day = localDay(new Date(now))
  await writeFile(
    join(dir, 'metrics', `metrics-${day}.jsonl`),
    `{bad json}\n${JSON.stringify(rec(now - 60000, 10, 20))}\n\n`,
    'utf8',
  )
  try {
    const b = await computeBaseline({ dataDir: dir, now })
    assert.equal(b.samples, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})


// ---------------- 固定窗口语义 ----------------

test('固定窗口：只统计 [startAt, startAt+24h]，不随 now 滚动', async () => {
  const startAt = Date.UTC(2026, 11, 1, 0, 0, 0)
  const records = []
  // 从 startAt 起连续 48 小时，每 2 分钟一条
  for (let i = 0; i < 1440; i += 1) records.push(rec(startAt + i * 120000, 10, 20))
  const dir = await makeDir(records)
  try {
    // 在 48 小时后计算，窗口仍应只覆盖前 24 小时
    const now = startAt + 48 * 3600000
    const b = await computeBaseline({ dataDir: dir, now, startAt, intervalSeconds: 120 })
    assert.equal(b.start_at, new Date(startAt).toISOString())
    assert.equal(b.end_at, new Date(startAt + 24 * 3600000).toISOString())
    // 24 小时 / 2 分钟 = 720 条
    assert.equal(b.samples, 720, `应只统计窗口内 720 条，得到 ${b.samples}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('起点之前的记录不计入', async () => {
  const startAt = Date.UTC(2026, 11, 2, 0, 0, 0)
  const records = []
  // 起点前 12 小时 + 起点后 12 小时
  for (let i = 0; i < 360; i += 1) records.push(rec(startAt - 12 * 3600000 + i * 120000, 99, 99))
  for (let i = 0; i < 360; i += 1) records.push(rec(startAt + i * 120000, 10, 20))
  const dir = await makeDir(records)
  try {
    const b = await computeBaseline({ dataDir: dir, now: startAt + 12 * 3600000, startAt })
    // 起点前那批 CPU=99，若被计入，max 会是 99
    assert.equal(b.stats['cpu.util'].max, 10, '起点前的高值不应出现在统计里')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('采集不连续时覆盖率不足，不 ready', async () => {
  // 覆盖率现在按「实际间隔中位数」算，所以不能靠「间隔均匀但条数少」来造缺口：
  // 那样中位数本身就是 288 秒，覆盖率永远是 100%。
  // 真实的缺口是「中间停了一段」，这里造 24 小时里只有前 6 小时有数据。
  const now = Date.UTC(2026, 11, 2, 12, 0, 0)
  const startAt = now - 25 * 3600000
  const records = []
  for (let i = 0; i < 360; i += 1) records.push(rec(startAt + i * 60000, 10, 20))  // 前 6 小时，每分钟一条
  const dir = await makeDir(records)
  try {
    const b = await computeBaseline({ dataDir: dir, now, startAt, intervalSeconds: 60 })
    assert.equal(b.ready, false)
    assert.ok(b.coverage_pct < 80, `覆盖率应不足，得到 ${b.coverage_pct}`)
    assert.ok(b.reason.includes('覆盖率') || b.reason.includes('样本'), b.reason)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('实际间隔与配置不符时，覆盖率按实际间隔算', async () => {
  // 实测踩到：配置 60 秒，定时器实际跑成 120 秒，
  // 24 小时只有 726 条，按 60 秒算覆盖率 50%，看起来像中断，其实一条没少。
  const now = Date.UTC(2026, 11, 2, 12, 0, 0)
  const startAt = now - 25 * 3600000
  const records = []
  for (let i = 0; i < 720; i += 1) records.push(rec(startAt + i * 120000, 10, 20))  // 120 秒一条
  const dir = await makeDir(records)
  try {
    const b = await computeBaseline({ dataDir: dir, now, startAt, intervalSeconds: 60 })
    assert.equal(b.actual_interval_seconds, 120, '应识别出实际间隔 120 秒')
    assert.ok(b.coverage_pct >= 99, `按实际间隔算覆盖率应接近 100%，得到 ${b.coverage_pct}`)
    assert.equal(b.ready, true, '数据完整就应该 ready')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('medianInterval 从记录还原真实间隔', async () => {
  const { medianInterval } = await import('../src/baseline.js')
  const mk = (secs) => secs.map((s, i) => ({ ts_ms: i === 0 ? 0 : secs.slice(0, i).reduce((a, b) => a + b, 0) * 1000 }))
  // 全部 120 秒
  assert.equal(medianInterval(mk([120, 120, 120, 120])), 120)
  // 少量长间隔不影响中位数
  assert.equal(medianInterval(mk([60, 60, 3600, 60, 60, 60])), 60)
  // 记录太少退回配置值
  assert.equal(medianInterval([], 60), 60)
  assert.equal(medianInterval([{ ts_ms: 1 }], 60), 60)
})

test('不传 startAt 时用最早一条记录作为起点', async () => {
  const now = Date.UTC(2026, 11, 2, 12, 0, 0)
  const firstTs = now - 10 * 3600000
  const records = Array.from({ length: 100 }, (_, i) => rec(firstTs + i * 60000, 10, 20))
  const dir = await makeDir(records)
  try {
    const b = await computeBaseline({ dataDir: dir, now })
    assert.equal(b.start_at, new Date(firstTs).toISOString(), '应取最早一条记录')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('窗口未走完时覆盖率按已过时长算，不应虚低', async () => {
  const now = Date.UTC(2026, 11, 2, 12, 0, 0)
  const startAt = now - 18 * 3600000
  // 18 小时完整采集：18 * 60 = 1080 条
  const records = Array.from({ length: 1080 }, (_, i) => rec(startAt + i * 60000, 10, 20))
  const dir = await makeDir(records)
  try {
    const b = await computeBaseline({ dataDir: dir, now, startAt, intervalSeconds: 60 })
    // 若拿完整 24h 的 1440 当分母会算出 75%，看起来像采集中断
    assert.ok(b.coverage_pct >= 99, `18 小时采满应接近 100%，得到 ${b.coverage_pct}%`)
    assert.equal(b.ready, false, '时间没满仍不 ready')
    assert.ok(b.reason.includes('还需采集'), b.reason)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('maxSamplingGap 识别采集中断', () => {
  const t = (m) => m * 60000
  // 正常：每分钟一条
  assert.equal(maxSamplingGap([t(0), t(1), t(2), t(3)]), t(1))
  // 中间停了 3 小时（插件被停用）
  assert.equal(maxSamplingGap([t(0), t(1), t(181), t(182)]), t(180))
  // 少于两条看不出间隔
  assert.equal(maxSamplingGap([t(5)]), 0)
  assert.equal(maxSamplingGap([]), 0)
  // 乱序也要算对
  assert.equal(maxSamplingGap([t(10), t(0), t(5)]), t(5))
})

test('单次超过 3 小时、或累计超过 5 小时都算中断', async () => {
  const { analyzeSamplingGaps, BASELINE_GAP_MS, BASELINE_TOTAL_GAP_MS } = await import('../src/baseline.js')
  const M = 60000
  // 造数据：采 runMin 分钟，停 gapMin 分钟，重复 times 次
  const build = (times, runMin, gapMin) => {
    const out = []
    let t = 0
    for (let i = 0; i < times; i += 1) {
      for (let m = 0; m < runMin; m += 1) out.push((t + m) * M)
      t += runMin + gapMin
    }
    for (let m = 0; m < runMin; m += 1) out.push((t + m) * M)
    return out
  }

  // 一次停机 4 小时：单次超阈值
  const once = analyzeSamplingGaps(build(1, 60, 240))
  assert.ok(once.interrupted, '一次 4 小时应判定为中断')
  assert.equal(once.median, M, '正常间隔 60 秒')

  // 三次各停 2 小时：单次都没超 3 小时，累计 6 小时超 5 小时
  const many = analyzeSamplingGaps(build(3, 60, 120))
  assert.ok(many.interrupted, '三次各 2 小时累计 6 小时应判定为中断')
  assert.ok(many.maxGap <= BASELINE_GAP_MS, '单次都没超过 3 小时')
  assert.ok(many.totalGap > BASELINE_TOTAL_GAP_MS, '累计应超过 5 小时')

  // 一天重启 20 次、每次只停 1 分钟：不能算中断
  const restarts = analyzeSamplingGaps(build(20, 60, 1))
  assert.ok(!restarts.interrupted, '频繁重启不能触发重置')
  assert.equal(restarts.totalGap, 0, '重启那点时间不计入累计')

  // 十次各停 40 分钟：单次不到 3 小时，累计约 6.7 小时
  const medium = analyzeSamplingGaps(build(10, 60, 40))
  assert.ok(medium.interrupted, '十次 40 分钟累计应触发')

  // 正常采样：每分钟一条，两小时
  const normal = []
  for (let m = 0; m <= 120; m += 1) normal.push(m * M)
  const ok = analyzeSamplingGaps(normal)
  assert.ok(!ok.interrupted, '正常采样不能判定为中断')
  assert.equal(ok.totalGap, 0)
})

test('中位数识别正常间隔，重启不被误判', async () => {
  const { analyzeSamplingGaps } = await import('../src/baseline.js')
  const M = 60000
  // 正常 60 秒一条，中间一次只停了 1 分钟
  const times = []
  for (let m = 0; m <= 60; m += 1) times.push(m * M)
  for (let m = 62; m <= 120; m += 1) times.push(m * M)
  const r = analyzeSamplingGaps(times)
  assert.equal(r.median, M)
  assert.ok(!r.interrupted, '停 1 分钟不算中断')
  // 120 秒间隔的远程主机同样适用
  const remote = []
  for (let m = 0; m <= 60; m += 1) remote.push(m * 2 * M)
  for (let m = 62; m <= 120; m += 1) remote.push(m * 2 * M)
  const r2 = analyzeSamplingGaps(remote)
  assert.equal(r2.median, 2 * M)
  assert.ok(!r2.interrupted)
})
test('中断后：已完成的基线只标记过时，不重新采集', async () => {
  // 实际故障：采满 24 小时出了推荐值，关机一晚再打开，
  // resetBaselineIfInterrupted 把 startAt 重置，推荐值全丢。
  const { baselineInterruptionAction } = await import('../src/baseline.js')
  const interrupted = { interrupted: true, maxGap: 18 * 3600000, totalGap: 18 * 3600000 }
  const clean = { interrupted: false, maxGap: 60000, totalGap: 0 }

  // 已出结果 → 保留，只标记
  assert.equal(
    baselineInterruptionAction({ status: 'ready', startAt: 1, result: { ready: true } }, interrupted),
    'mark-stale',
  )
  // 结果在缓存里但 status 还是 collecting → 同样保留
  assert.equal(
    baselineInterruptionAction({ status: 'collecting', startAt: 1, result: { ready: true } }, interrupted),
    'mark-stale',
  )
  // 还在采集期 → 重新计时
  assert.equal(
    baselineInterruptionAction({ status: 'collecting', startAt: 1, result: null }, interrupted),
    'restart',
  )
  // 没有中断 → 什么都不做
  assert.equal(
    baselineInterruptionAction({ status: 'collecting', startAt: 1, result: null }, clean),
    'none',
  )
  // 已应用 / 已忽略 → 不碰
  assert.equal(baselineInterruptionAction({ status: 'applied', startAt: 1 }, interrupted), 'none')
  assert.equal(baselineInterruptionAction({ status: 'dismissed', startAt: 1 }, interrupted), 'none')
})

test('18 小时的间隔会被判为中断', async () => {
  const { analyzeSamplingGaps } = await import('../src/baseline.js')
  const startAt = Date.now() - 30 * 3600000
  const times = []
  for (let t = startAt; t < startAt + 24 * 3600000; t += 60000) times.push(t)
  times.push(startAt + 24 * 3600000 + 18 * 3600000)
  const gaps = analyzeSamplingGaps(times)
  assert.ok(gaps.interrupted)
  assert.ok(gaps.maxGap >= 18 * 3600000)
})

test('样本门槛按采集间隔推导，不写死 720', async () => {
  // 实际故障：180 秒间隔的机器 24 小时最多 480 条，固定门槛 720 永远达不到，
  // 看板一直显示「样本不足：477 / 720」，明明覆盖率 99.4%。
  const { minSamplesFor } = await import('../src/baseline.js')

  // 60 秒：理论 1440，门槛仍是 720（和旧行为一致）
  assert.equal(minSamplesFor(1440), 720)
  // 120 秒：理论 720，门槛 576
  assert.equal(minSamplesFor(720), 576)
  // 180 秒：理论 480，门槛 384（477 条就能过）
  assert.equal(minSamplesFor(480), 384)
  // 300 秒：理论 288，门槛 230
  assert.equal(minSamplesFor(288), 230)
  // 900 秒：理论 96，门槛 77
  assert.equal(minSamplesFor(96), 77)
  // 异常输入退回上限，不抛错
  assert.equal(minSamplesFor(0), 720)
  assert.equal(minSamplesFor(null), 720)
})

test('180 秒间隔、477 个样本的窗口可以就绪', async () => {
  // 用 code 主机的真实形态造数据：24 小时、每 180 秒一条，共 480 条（少 3 条）
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { computeBaseline } = await import('../src/baseline.js')

  const dir = await mkdtemp(join(tmpdir(), 'bl-180-'))
  await mkdir(join(dir, 'metrics'), { recursive: true })

  const startAt = Date.now() - 25 * 3600000
  const lines = []
  for (let i = 0; i < 477; i += 1) {
    const ts = startAt + i * 180000
    lines.push(JSON.stringify({
      ts_ms: ts,
      cpu: { util_pct: 20 + (i % 5), iowait_pct: 1, steal_pct: 0 },
      mem: { used_pct: 30 }, load: { per_core: 0.4 },
      disks: [], gpu: [], attr: {},
    }))
  }
  // 文件名必须带本地日期：窗口挑选靠文件名里的日期，用 'metrics-x.jsonl' 会被过滤掉
  const d = new Date(startAt)
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  await writeFile(join(dir, 'metrics', `metrics-${day}.jsonl`), lines.join('\n'))

  const r = await computeBaseline({ dataDir: dir, startAt, minHours: 24, intervalSeconds: 180 })
  assert.equal(r.actual_interval_seconds, 180)
  assert.equal(r.min_samples, 384, '门槛应按 180 秒推导为 384')
  assert.equal(r.ready, true, `477 条应达标，实际 ${r.reason}`)

  await rm(dir, { recursive: true, force: true })
})

test('改了基线算法必须 bump 缓存版本号', async () => {
  // 实际故障：样本门槛改好了，但旧缓存带着 algo_version:2 原样返回，
  // 看板继续显示「门槛 720」，让人以为改动没生效。
  const { readFile } = await import('node:fs/promises')
  const { fileURLToPath } = await import('node:url')
  const { dirname, join } = await import('node:path')
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  const src = await readFile(join(root, 'index.js'), 'utf8')

  const m = /BASELINE_ALGO_VERSION = (\d+)/.exec(src)
  assert.ok(m, '应能读到算法版本号')
  // 门槛改成按间隔推导那次把版本从 2 提到 3；低于 3 说明缓存不会失效
  assert.ok(Number(m[1]) >= 3, `算法版本应 >= 3，实际 ${m[1]}`)
})

/**
 * 趋势聚合测试：分桶正确性、缺口处理、时间范围过滤、空数据边界。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { buildTrend, RANGES, METRICS } from '../src/trend.js'
import { localDay } from '../src/day.js'

/** 造一个临时数据目录，写入若干条记录。 */
async function makeDataDir(records) {
  const dir = await mkdtemp(join(tmpdir(), 'trend-test-'))
  await mkdir(join(dir, 'metrics'), { recursive: true })
  const byDay = new Map()
  for (const r of records) {
    // 与采集器同口径：文件名用本地日期
    const day = localDay(new Date(r.ts_ms))
    if (!byDay.has(day)) byDay.set(day, [])
    byDay.get(day).push(r)
  }
  for (const [day, rows] of byDay) {
    const lines = rows.map((r) => JSON.stringify(r)).join('\n')
    await writeFile(join(dir, 'metrics', `metrics-${day}.jsonl`), `${lines}\n`, 'utf8')
  }
  return dir
}

function rec(tsMs, cpuUtil, memUsed, extra = {}) {
  return {
    ts_ms: tsMs,
    ncpu: 4,
    cpu: { util: cpuUtil, iowait: 0 },
    load: { load1: 1 },
    mem: { used_pct: memUsed, swap_used_pct: 0 },
    net: { tcp: { retrans_pct: 0.1 }, eth0: { rx_bps: 1000, tx_bps: 2000 } },
    gpu: [],
    disks: [{ mount: '/', used_pct: 40 }],
    ...extra,
  }
}

test('按时间范围过滤记录', async () => {
  const now = Date.UTC(2026, 11, 2, 12, 0, 0)
  const records = [
    rec(now - 30 * 60000, 10, 20),          // 30 分钟前，在 1h 内
    rec(now - 3 * 3600000, 50, 60),         // 3 小时前，不在 1h 内
    rec(now - 20 * 3600000, 90, 80),        // 20 小时前，在 24h 内
  ]
  const dir = await makeDataDir(records)
  try {
    const t1 = await buildTrend({ dataDir: dir, range: '1h', now })
    assert.equal(t1.sample_count, 1, '1h 范围只应有 1 条')

    const t24 = await buildTrend({ dataDir: dir, range: '24h', now })
    assert.equal(t24.sample_count, 3, '24h 范围应有 3 条')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('分桶取均值与峰值', async () => {
  const now = Date.UTC(2026, 11, 2, 12, 0, 0)
  // 1h 范围 120 个桶，桶宽 30 秒。在同一个桶里放 3 条
  const base = now - 3600000 + 1000
  const records = [
    rec(base, 10, 20),
    rec(base + 2000, 20, 30),
    rec(base + 4000, 60, 40),
  ]
  const dir = await makeDataDir(records)
  try {
    const t = await buildTrend({ dataDir: dir, range: '1h', metrics: ['cpu.util'], now })
    const first = t.series['cpu.util'].avg.findIndex((v) => v !== null)
    assert.ok(first >= 0, '应有非空点')
    assert.equal(t.series['cpu.util'].avg[first], 30, '均值应为 (10+20+60)/3')
    assert.equal(t.series['cpu.util'].max[first], 60, '峰值应为 60')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('缺口补 null 而不是 0', async () => {
  const now = Date.UTC(2026, 11, 2, 12, 0, 0)
  // 只在范围开头和结尾各放一条，中间全空
  const records = [
    rec(now - 3600000 + 1000, 10, 20),
    rec(now - 1000, 90, 80),
  ]
  const dir = await makeDataDir(records)
  try {
    const t = await buildTrend({ dataDir: dir, range: '1h', metrics: ['cpu.util'], now })
    const nulls = t.series['cpu.util'].avg.filter((v) => v === null).length
    assert.ok(nulls > t.points * 0.9, `中间应有大量 null，实际 ${nulls}/${t.points}`)
    // 关键：缺口不能被填成 0，否则图上会出现一条贴底的假线
    assert.ok(!t.series['cpu.util'].avg.includes(0), '缺口不应填 0')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('无数据时返回空结构而不是抛错', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'trend-empty-'))
  await mkdir(join(dir, 'metrics'), { recursive: true })
  try {
    const t = await buildTrend({ dataDir: dir, range: '24h' })
    assert.equal(t.sample_count, 0)
    assert.equal(t.timestamps.length, 0)
    assert.ok(t.empty)
    assert.ok(t.series['cpu.util'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('目录不存在时也不崩', async () => {
  const t = await buildTrend({ dataDir: '/nonexistent/path/xyz', range: '1h' })
  assert.equal(t.sample_count, 0)
})

test('只返回请求的指标', async () => {
  const now = Date.UTC(2026, 11, 2, 12, 0, 0)
  const dir = await makeDataDir([rec(now - 60000, 10, 20)])
  try {
    const t = await buildTrend({
      dataDir: dir, range: '1h', metrics: ['cpu.util', 'mem.used_pct'], now,
    })
    assert.deepEqual(Object.keys(t.series).sort(), ['cpu.util', 'mem.used_pct'])
    assert.deepEqual(Object.keys(t.meta).sort(), ['cpu.util', 'mem.used_pct'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('未知指标被忽略', async () => {
  const now = Date.UTC(2026, 11, 2, 12, 0, 0)
  const dir = await makeDataDir([rec(now - 60000, 10, 20)])
  try {
    const t = await buildTrend({
      dataDir: dir, range: '1h', metrics: ['cpu.util', 'not.a.metric'], now,
    })
    assert.deepEqual(Object.keys(t.series), ['cpu.util'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('GPU 多卡取最大值', async () => {
  const now = Date.UTC(2026, 11, 2, 12, 0, 0)
  const r = rec(now - 60000, 10, 20)
  r.gpu = [
    { util_pct: 30, mem_used_pct: 50, temp_c: 60, power_pct: 40 },
    { util_pct: 95, mem_used_pct: 90, temp_c: 75, power_pct: 80 },
    { util_pct: 60, mem_used_pct: 70, temp_c: 65, power_pct: 50 },
  ]
  const dir = await makeDataDir([r])
  try {
    const t = await buildTrend({ dataDir: dir, range: '1h', metrics: ['gpu.util', 'gpu.mem_pct'], now })
    const u = t.series['gpu.util'].avg.filter((v) => v !== null)
    const m = t.series['gpu.mem_pct'].avg.filter((v) => v !== null)
    assert.equal(u[0], 95, 'GPU 利用率应取最大卡')
    assert.equal(m[0], 90, 'GPU 显存应取最大卡')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('阈值随 meta 一起返回', async () => {
  const now = Date.UTC(2026, 11, 2, 12, 0, 0)
  const dir = await makeDataDir([rec(now - 60000, 10, 20)])
  try {
    const t = await buildTrend({
      dataDir: dir,
      range: '1h',
      metrics: ['cpu.util'],
      thresholds: { 'cpu.util': { warn: 85, crit: 95 } },
      now,
    })
    assert.deepEqual(t.meta['cpu.util'].threshold, { warn: 85, crit: 95 })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('坏行被跳过而不是让整个查询失败', async () => {
  const now = Date.UTC(2026, 11, 2, 12, 0, 0)
  const dir = await mkdtemp(join(tmpdir(), 'trend-bad-'))
  await mkdir(join(dir, 'metrics'), { recursive: true })
  const day = localDay(new Date(now))
  const good = JSON.stringify(rec(now - 60000, 10, 20))
  await writeFile(
    join(dir, 'metrics', `metrics-${day}.jsonl`),
    `{not json}\n${good}\n\n{"ts_ms": "wrong type"}\n`,
    'utf8',
  )
  try {
    const t = await buildTrend({ dataDir: dir, range: '1h', metrics: ['cpu.util'], now })
    assert.equal(t.sample_count, 1, '只有 1 条有效记录')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('所有时间范围都能生成正确点数', async () => {
  const now = Date.UTC(2026, 11, 2, 12, 0, 0)
  const dir = await makeDataDir([rec(now - 60000, 10, 20)])
  try {
    for (const [key, spec] of Object.entries(RANGES)) {
      const t = await buildTrend({ dataDir: dir, range: key, metrics: ['cpu.util'], now })
      assert.equal(t.points, spec.points, `${key} 应有 ${spec.points} 个点`)
      assert.equal(t.timestamps.length, spec.points)
      assert.equal(t.series['cpu.util'].avg.length, spec.points)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('METRICS 里每个指标的 pick 都能安全处理空记录', () => {
  for (const [key, def] of Object.entries(METRICS)) {
    // 缺字段时 pick 返回 undefined 或 null 都行，关键是「不抛错」；
    // 聚合循环里的 pickValue 会把它统一成 null。
    assert.doesNotThrow(() => def.pick({}), `${key} 应能处理空对象`)
    const v = def.pick({})
    assert.ok(v === null || v === undefined, `${key} 在空对象上应为空值，实际 ${v}`)
    assert.equal(typeof def.label, 'string')
    assert.equal(typeof def.unit, 'string')
  }
})

test('diskTotalPct 按块设备去重，不重复计算同一分区', async () => {
  const { diskTotalPct } = await import('../src/trend.js')
  // /、/tmp、/var/tmp 都是同一块 nvme0n1p2，只能算一次
  const disks = [
    { mount: '/', block_dev: 'nvme0n1', total_bytes: 100, used_bytes: 40, used_pct: 40 },
    { mount: '/tmp', block_dev: 'nvme0n1', total_bytes: 100, used_bytes: 40, used_pct: 40 },
    { mount: '/var/tmp', block_dev: 'nvme0n1', total_bytes: 100, used_bytes: 40, used_pct: 40 },
    { mount: '/mnt/data', block_dev: 'sda', total_bytes: 300, used_bytes: 30, used_pct: 10 },
  ]
  // 去重后：nvme0n1 100/40 + sda 300/30 = 70/400 = 17.5%
  // 不去重会得到 150/600 = 25%，明显偏高
  assert.equal(diskTotalPct(disks), 17.5)
})

test('diskTotalPct 同一设备保留路径最短的挂载点', async () => {
  const { diskTotalPct } = await import('../src/trend.js')
  const disks = [
    { mount: '/var/snap/firefox/common/host-hunspell', block_dev: 'nvme0n1', total_bytes: 100, used_bytes: 50, used_pct: 50 },
    { mount: '/', block_dev: 'nvme0n1', total_bytes: 100, used_bytes: 50, used_pct: 50 },
  ]
  // 只算一次，50%
  assert.equal(diskTotalPct(disks), 50)
})

test('diskTotalPct 对空输入与缺字段返回 null', async () => {
  const { diskTotalPct } = await import('../src/trend.js')
  assert.equal(diskTotalPct([]), null)
  assert.equal(diskTotalPct(null), null)
  assert.equal(diskTotalPct([{ mount: '/', used_pct: 50 }]), null, '缺 total_bytes 应返回 null')
})

test('趋势里的 disk.used_pct 与看板卡片同口径', async () => {
  const now = Date.UTC(2026, 11, 2, 12, 0, 0)
  const r = rec(now - 60000, 10, 20)
  r.disks = [
    { mount: '/', block_dev: 'nvme0n1', total_bytes: 100, used_bytes: 40, used_pct: 40 },
    { mount: '/tmp', block_dev: 'nvme0n1', total_bytes: 100, used_bytes: 40, used_pct: 40 },
    { mount: '/data', block_dev: 'sda', total_bytes: 300, used_bytes: 30, used_pct: 10 },
  ]
  const dir = await makeDataDir([r])
  try {
    const t = await buildTrend({ dataDir: dir, range: '1h', metrics: ['disk.used_pct'], now })
    const v = t.series['disk.used_pct'].avg.filter((x) => x !== null)
    assert.equal(v[0], 17.5, '应是去重后的合计，不是单盘最大值 40')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('趋势返回 gap_ms，前端可跨稀疏采样空桶连线', async () => {
  const now = Date.UTC(2026, 11, 2, 12, 0, 0)
  const records = []
  for (let i = 0; i < 10; i += 1) records.push(rec(now - 10 * 60000 + i * 60000, 20 + i, 30 + i))
  const dir = await makeDataDir(records)
  try {
    const t = await buildTrend({ dataDir: dir, range: '1h', metrics: ['cpu.util'], now })
    assert.equal(t.sample_count, 10)
    assert.ok(t.gap_ms >= 60000, `gap_ms 应覆盖 60s 采样间隔，实际 ${t.gap_ms}`)
    const nonNull = t.series['cpu.util'].avg.filter((v) => v !== null).length
    assert.equal(nonNull, 10)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})


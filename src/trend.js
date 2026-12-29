/**
 * 历史趋势：读 metrics jsonl，聚合成固定点数的序列给前端画图。
 *
 * 为什么必须在服务端聚合：
 *   每条采集记录约 25 KB（含完整归因），一小时 60 条 = 1.5 MB，
 *   7 天就是 250 MB。直接丢给浏览器会卡死，也没必要——
 *   画一条 600 像素宽的线，最多需要 600 个点。
 *
 * 聚合方式：把时间范围切成 N 个桶，每个桶取该桶内采样的均值与峰值。
 * 均值用于画线，峰值用于判断「这个区间里有没有冲高」。
 */

import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { localDayOf } from './day.js'
import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'

/** 可选的时间范围（小时）与默认点数。 */
export const RANGES = {
  '1h': { hours: 1, points: 120 },
  '6h': { hours: 6, points: 180 },
  '24h': { hours: 24, points: 288 },
  '7d': { hours: 24 * 7, points: 336 },
  '30d': { hours: 24 * 30, points: 360 },
}

/** 前端能选的指标，key 与取值函数一一对应。 */
export const METRICS = {
  'cpu.util': { label: 'CPU 使用率', unit: '%', pick: (r) => r.cpu?.util },
  'cpu.iowait': { label: 'IO 等待', unit: '%', pick: (r) => r.cpu?.iowait },
  'load.per_core': {
    label: '负载/核',
    unit: '',
    pick: (r) => (r.load?.load1 !== undefined && r.load?.load1 !== null && r.ncpu
      ? r.load.load1 / r.ncpu
      : null),
  },
  'mem.used_pct': { label: '内存使用率', unit: '%', pick: (r) => r.mem?.used_pct },
  'swap.used_pct': { label: 'Swap 使用率', unit: '%', pick: (r) => r.mem?.swap_used_pct },
  'net.retrans_pct': { label: 'TCP 重传率', unit: '%', pick: (r) => r.net?.tcp?.retrans_pct },
  'net.rx_mbps': {
    label: '网络入站',
    unit: 'MB/s',
    pick: (r) => {
      // 取物理网卡里最大的那一张
      let max = null
      for (const [name, v] of Object.entries(r.net || {})) {
        if (name === 'tcp') continue
        const mbps = (v.rx_bps || 0) / 1e6
        if (max === null || mbps > max) max = mbps
      }
      return max
    },
  },
  'net.tx_mbps': {
    label: '网络出站',
    unit: 'MB/s',
    pick: (r) => {
      let max = null
      for (const [name, v] of Object.entries(r.net || {})) {
        if (name === 'tcp') continue
        const mbps = (v.tx_bps || 0) / 1e6
        if (max === null || mbps > max) max = mbps
      }
      return max
    },
  },
  'gpu.util': { label: 'GPU 利用率', unit: '%', pick: (r) => maxOf(r.gpu, 'util_pct') },
  'gpu.mem_pct': { label: 'GPU 显存', unit: '%', pick: (r) => maxOf(r.gpu, 'mem_used_pct') },
  'gpu.temp': { label: 'GPU 温度', unit: '°C', pick: (r) => maxOf(r.gpu, 'temp_c') },
  'gpu.power_pct': { label: 'GPU 功耗', unit: '%', pick: (r) => maxOf(r.gpu, 'power_pct') },
  'traffic.quota_pct': { label: '流量配额', unit: '%', pick: (r) => r.traffic?.quota_pct },
  'disk.used_pct': {
    label: '磁盘使用率',
    unit: '%',
    // 与看板磁盘卡片同一口径：按块设备去重后的「合计已用 / 合计容量」。
    // 不能取单盘最大值，也不能直接求和——/、/tmp、/var/tmp 常常是同一分区，
    // 直接求和会把同一块盘算好几遍。
    pick: (r) => diskTotalPct(r.disks),
  },
}

/**
 * 按块设备去重后算合计使用率。
 * 同一块盘有多个挂载点时只算一次（保留路径最短的那个）。
 */
export function diskTotalPct(disks) {
  if (!Array.isArray(disks) || disks.length === 0) return null
  const byDev = new Map()
  for (const d of disks) {
    if (!d || d.used_pct === null || d.used_pct === undefined) continue
    if (!Number.isFinite(d.total_bytes) || !Number.isFinite(d.used_bytes)) continue
    const key = d.block_dev || d.dev || d.mount
    const prev = byDev.get(key)
    if (!prev || String(d.mount).length < String(prev.mount).length) byDev.set(key, d)
  }
  if (byDev.size === 0) return null
  let total = 0
  let used = 0
  for (const d of byDev.values()) {
    total += d.total_bytes
    used += d.used_bytes
  }
  return total > 0 ? Math.round((used / total) * 10000) / 100 : null
}

function maxOf(arr, field) {
  if (!Array.isArray(arr) || arr.length === 0) return null
  let max = null
  for (const item of arr) {
    const v = item?.[field]
    if (v === null || v === undefined || !Number.isFinite(Number(v))) continue
    const n = Number(v)
    if (max === null || n > max) max = n
  }
  return max
}

/** 文件名里的日期。 */
function dayOf(name) {
  const m = name.match(/(\d{4}-\d{2}-\d{2})/)
  return m ? m[1] : null
}

/**
 * 流式读取某个 jsonl 文件，只保留落在 [fromMs, toMs] 的记录，
 * 并且只提取需要的字段，避免把整条 25 KB 记录留在内存里。
 */
async function readRecordsInRange(path, fromMs, toMs, wantFields) {
  const out = []
  const stream = createReadStream(path, { encoding: 'utf8' })
  const rl = createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const line of rl) {
      if (!line) continue
      let r
      try {
        r = JSON.parse(line)
      } catch {
        continue
      }
      const t = r.ts_ms
      if (!Number.isFinite(t) || t < fromMs || t > toMs) continue
      out.push(pickFields(r, wantFields))
    }
  } catch {
    // 单个文件读失败不影响整体
  } finally {
    rl.close()
    stream.destroy()
  }
  return out
}

/**
 * 统一把 pick 的结果归一化成 number | null。
 *
 * 各 pick 直接返回 r.cpu?.util 这类可选链结果，缺字段时是 undefined。
 * 下游虽然也能跳过 undefined，但统一成 null 让「缺口」的语义更明确。
 */
function pickValue(def, r) {
  const v = def.pick(r)
  if (v === null || v === undefined) return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/** 只保留画图需要的字段，把 25 KB 压到几百字节。 */
function pickFields(r, want) {
  const slim = { ts_ms: r.ts_ms }
  if (want.gpu && Array.isArray(r.gpu)) {
    slim.gpu = r.gpu.map((g) => ({
      util_pct: g.util_pct,
      mem_used_pct: g.mem_used_pct,
      temp_c: g.temp_c,
      power_pct: g.power_pct,
    }))
  }
  if (want.disks && Array.isArray(r.disks)) {
    // 保留块设备与容量，diskTotalPct 需要它们做去重与合计
    slim.disks = r.disks.map((d) => ({
      mount: d.mount,
      block_dev: d.block_dev,
      used_pct: d.used_pct,
      total_bytes: d.total_bytes,
      used_bytes: d.used_bytes,
    }))
  }
  if (want.cpu) slim.cpu = { util: r.cpu?.util, iowait: r.cpu?.iowait }
  if (want.load) slim.load = { load1: r.load?.load1 }
  if (want.ncpu) slim.ncpu = r.ncpu
  if (want.mem) slim.mem = { used_pct: r.mem?.used_pct, swap_used_pct: r.mem?.swap_used_pct }
  if (want.traffic) slim.traffic = { quota_pct: r.traffic?.quota_pct }
  if (want.net) {
    slim.net = { tcp: r.net?.tcp ? { retrans_pct: r.net.tcp.retrans_pct } : undefined }
    for (const [k, v] of Object.entries(r.net || {})) {
      if (k === 'tcp') continue
      slim.net[k] = { rx_bps: v.rx_bps, tx_bps: v.tx_bps }
    }
  }
  return slim
}

/**
 * 聚合趋势。
 *
 * @param {object} opts
 * @param {string} opts.dataDir 数据目录
 * @param {string} opts.range 时间范围键（1h/6h/24h/7d/30d）
 * @param {string[]} [opts.metrics] 要返回的指标，缺省全部
 * @param {object} [opts.thresholds] 阈值表，用于回传参考线
 * @param {number} [opts.now] 当前时间（毫秒），测试时可注入
 */
export async function buildTrend(opts) {
  const {
    dataDir,
    range = '24h',
    metrics,
    thresholds = {},
    now = Date.now(),
  } = opts

  const spec = RANGES[range] || RANGES['24h']
  const fromMs = now - spec.hours * 3600 * 1000
  const toMs = now

  const wanted = (metrics && metrics.length
    ? metrics.filter((m) => m in METRICS)
    : Object.keys(METRICS))
  const fields = {
    cpu: wanted.some((m) => m.startsWith('cpu.')),
    load: wanted.includes('load.per_core'),
    ncpu: wanted.includes('load.per_core'),
    mem: wanted.some((m) => m.startsWith('mem.') || m.startsWith('swap.')),
    net: wanted.some((m) => m.startsWith('net.')),
    gpu: wanted.some((m) => m.startsWith('gpu.')),
    disks: wanted.some((m) => m.startsWith('disk.')),
    traffic: wanted.some((m) => m.startsWith('traffic.')),
  }

  // 只读覆盖该时间范围的文件
  const dir = join(dataDir, 'metrics')
  let files = []
  try {
    files = (await readdir(dir)).filter((f) => f.startsWith('metrics-') && f.endsWith('.jsonl')).sort()
  } catch {
    return emptyTrend(range, spec, wanted, thresholds, now)
  }
  // 文件名是本地日期，见 day.js
  const fromDay = localDayOf(fromMs)
  const toDay = localDayOf(toMs)
  files = files.filter((f) => {
    const d = dayOf(f)
    return d && d >= fromDay && d <= toDay
  })

  const records = []
  for (const f of files) {
    const batch = await readRecordsInRange(join(dir, f), fromMs, toMs, fields)
    records.push(...batch)
  }
  records.sort((a, b) => a.ts_ms - b.ts_ms)

  if (records.length === 0) {
    return emptyTrend(range, spec, wanted, thresholds, now, files.length)
  }

  // 分桶聚合
  const bucketMs = (toMs - fromMs) / spec.points
  // 实际采样的中位间隔，用于前端判断空桶是否只是采样稀疏（不是真的中断）。
  // 例如 1h 图桶宽 30s，本机采样 60s、远程 180s，空桶是正常的。
  const gaps = []
  for (let i = 1; i < records.length; i += 1) {
    const dt = records[i].ts_ms - records[i - 1].ts_ms
    if (dt > 0) gaps.push(dt)
  }
  gaps.sort((a, b) => a - b)
  const medianGap = gaps.length ? gaps[Math.floor(gaps.length / 2)] : bucketMs
  const gapMs = Math.round(Math.max(bucketMs * 1.5, medianGap * 2.5))
  const buckets = new Map()
  for (const r of records) {
    const idx = Math.min(spec.points - 1, Math.floor((r.ts_ms - fromMs) / bucketMs))
    let b = buckets.get(idx)
    if (!b) {
      b = { sum: {}, cnt: {}, max: {}, ts: r.ts_ms }
      buckets.set(idx, b)
    }
    b.ts = r.ts_ms
    for (const m of wanted) {
      const v = pickValue(METRICS[m], r)
      if (v === null || v === undefined || !Number.isFinite(v)) continue
      b.sum[m] = (b.sum[m] || 0) + v
      b.cnt[m] = (b.cnt[m] || 0) + 1
      if (b.max[m] === undefined || v > b.max[m]) b.max[m] = v
    }
  }

  // 输出按桶顺序、缺口补 null，前端画线时自然断开
  const series = {}
  for (const m of wanted) series[m] = { avg: [], max: [] }
  const timestamps = []
  for (let i = 0; i < spec.points; i += 1) {
    const b = buckets.get(i)
    timestamps.push(Math.round(fromMs + i * bucketMs))
    for (const m of wanted) {
      if (!b || !b.cnt[m]) {
        series[m].avg.push(null)
        series[m].max.push(null)
        continue
      }
      series[m].avg.push(Math.round(b.sum[m] / b.cnt[m] * 100) / 100)
      series[m].max.push(Math.round(b.max[m] * 100) / 100)
    }
  }

  return {
    range,
    from_ms: Math.round(fromMs),
    to_ms: Math.round(toMs),
    bucket_ms: Math.round(bucketMs),
    gap_ms: gapMs,
    sample_count: records.length,
    points: spec.points,
    timestamps,
    series,
    meta: Object.fromEntries(wanted.map((m) => [m, {
      label: METRICS[m].label,
      unit: METRICS[m].unit,
      threshold: thresholds[m] ?? null,
    }])),
  }
}

function emptyTrend(range, spec, wanted, thresholds, now, fileCount = 0) {
  const fromMs = now - spec.hours * 3600 * 1000
  return {
    range,
    from_ms: Math.round(fromMs),
    to_ms: Math.round(now),
    bucket_ms: Math.round((now - fromMs) / spec.points),
    gap_ms: null,
    sample_count: 0,
    files_scanned: fileCount,
    points: spec.points,
    timestamps: [],
    series: Object.fromEntries(wanted.map((m) => [m, { avg: [], max: [] }])),
    meta: Object.fromEntries(wanted.map((m) => [m, {
      label: METRICS[m].label,
      unit: METRICS[m].unit,
      threshold: thresholds[m] ?? null,
    }])),
    empty: true,
  }
}

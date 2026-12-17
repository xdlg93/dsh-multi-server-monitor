/**
 * 基线推荐：用实际采集数据算出「这台机器应该用什么阈值」。
 *
 * 为什么不能一律用分位数推阈值：
 *   一台跑推理的机器 GPU 利用率 P95 就是 99%，照 P99.5×1.05 推会得到 100%，
 *   等于永远不告警；反过来一台平时 5% 的空闲机器，P99.5 只有 6%，
 *   推出来的阈值会让任何正常业务都触发告警。
 *
 * 所以按指标语义分三类：
 *   satur  资源耗尽（内存、显存、磁盘、温度）—— 用绝对安全上限做地板，基线只用来抬天花板
 *   util   资源打满（GPU 利用率、负载）—— 只在「长期不降」时有意义，基线高是正常的
 *   fault  故障信号（重传、丢包、iowait）—— 任何异常都值得看，用绝对值
 *
 * 推荐只写到看板的提示条，用户点「应用」才落盘。自动改阈值是危险的：
 * 用户不知道它什么时候变的，出问题时也对不上号。
 */

import { readdir } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { localDayOf } from './day.js'

/** 基线期长度：至少积累这么久才给推荐。 */
export const BASELINE_MIN_HOURS = 24

/** 至少要有这么多个采样点，否则分位数没有意义。 */
/**
 * 样本数门槛的上限。
 *
 * 720 = 24 小时 ÷ 120 秒，是按「两分钟采一次」算出来的。但它不能当成固定门槛：
 * 采集间隔 180 秒的机器 24 小时最多 480 条，永远达不到 720，会一直卡在
 * 「样本不足」——实测踩到过。
 *
 * 真正的门槛按理论样本数推导，见 minSamplesFor()。这个常量只用来封顶，
 * 保证快机器（60 秒）仍然要求足够多的样本。
 */
export const BASELINE_MIN_SAMPLES = 720

/**
 * 这台机器实际需要多少样本。
 *
 * 取「理论上限的 80%」和「720」的较小值：
 *   - 60 秒间隔 → 理论 1440 → 需要 720（和旧行为一致）
 *   - 120 秒间隔 → 理论 720  → 需要 576
 *   - 180 秒间隔 → 理论 480  → 需要 384
 *   - 900 秒间隔 → 理论 96   → 需要 77
 *
 * 0.8 与 BASELINE_MIN_COVERAGE 对齐，让「样本数」和「覆盖率」两个门槛
 * 用同一个标准，不再互相矛盾。
 */
export function minSamplesFor(fullExpected) {
  const expected = Number(fullExpected)
  if (!Number.isFinite(expected) || expected <= 0) return BASELINE_MIN_SAMPLES
  return Math.min(BASELINE_MIN_SAMPLES, Math.round(expected * BASELINE_MIN_COVERAGE / 100))
}

/** 覆盖率下限：采集器中途停过就会低于这个值，此时不建议用这批数据。 */
export const BASELINE_MIN_COVERAGE = 80

/**
 * 指标规则表。
 *
 * kind 决定推荐方式，floor/ceil 是绝对保护区间：
 *   - 低于 floor 的推荐值会被抬到 floor（防止把阈值定得太松）
 *   - 高于 ceil 的推荐值会被压到 ceil（防止定成永远不会触发的值）
 */
export const RULES = {
  'cpu.util': {
    kind: 'satur', floor: 60, ceil: 99,
    label: 'CPU 使用率', unit: '%',
  },
  'mem.used_pct': {
    kind: 'satur', floor: 70, ceil: 99,
    label: '内存使用率', unit: '%',
  },
  'swap.used_pct': {
    kind: 'satur', floor: 20, ceil: 95,
    label: 'Swap 使用率', unit: '%',
  },
  'gpu.mem_pct': {
    // 显存常驻是推理服务的常态，地板设高一点
    kind: 'satur', floor: 90, ceil: 99.5,
    label: 'GPU 显存', unit: '%',
  },
  'gpu.temp': {
    kind: 'satur', floor: 75, ceil: 95,
    label: 'GPU 温度', unit: '°C',
  },
  'disk.used_pct': {
    // 磁盘只涨不跌，用绝对阈值而不是分位数
    kind: 'satur', floor: 80, ceil: 95, absolute: true,
    label: '磁盘使用率', unit: '%',
  },
  'disk.inode_pct': {
    kind: 'satur', floor: 80, ceil: 95, absolute: true,
    label: 'inode 使用率', unit: '%',
  },
  'gpu.util': {
    kind: 'util', floor: 90, ceil: 100,
    label: 'GPU 利用率', unit: '%',
  },
  'gpu.power_pct': {
    kind: 'util', floor: 90, ceil: 100,
    label: 'GPU 功耗', unit: '%',
  },
  'load.per_core': {
    kind: 'util', floor: 1.0, ceil: 16,
    label: '负载/核', unit: '',
  },
  'cpu.iowait': {
    kind: 'fault', floor: 5, ceil: 60,
    label: 'IO 等待', unit: '%',
  },
  'cpu.steal': {
    kind: 'fault', floor: 2, ceil: 50,
    label: 'CPU 被抢', unit: '%',
  },
  'mem.psi_some': {
    kind: 'fault', floor: 5, ceil: 80,
    label: '内存压力', unit: '%',
  },
  'io.psi_some': {
    kind: 'fault', floor: 5, ceil: 80,
    label: 'IO 压力', unit: '%',
  },
  'net.retrans_pct': {
    kind: 'fault', floor: 0.5, ceil: 20,
    label: 'TCP 重传率', unit: '%',
  },
  'disk.io_util': {
    kind: 'fault', floor: 70, ceil: 99,
    label: '磁盘繁忙度', unit: '%',
  },
  'disk.io_await': {
    // 单位是毫秒：NVMe 正常 0.5ms、SATA SSD 1-3ms、机械盘 10ms 都算健康，
    // 所以地板要取「用户真能感觉到卡」的量级，不能贴着 0。
    kind: 'fault', floor: 50, ceil: 500,
    label: '磁盘等待', unit: 'ms',
  },
}

/** 线性插值分位数（与 numpy 默认口径一致）。 */
export function percentile(sorted, q) {
  if (!sorted || sorted.length === 0) return null
  if (sorted.length === 1) return sorted[0]
  const pos = ((sorted.length - 1) * q) / 100
  const lo = Math.floor(pos)
  const hi = Math.min(lo + 1, sorted.length - 1)
  const frac = pos - lo
  return sorted[lo] + (sorted[hi] - sorted[lo]) * frac
}

/** 统计一组数值。 */
export function summarize(values) {
  const v = values.filter((x) => x !== null && x !== undefined && Number.isFinite(x))
  if (v.length === 0) return null
  v.sort((a, b) => a - b)
  return {
    n: v.length,
    min: round(v[0]),
    p50: round(percentile(v, 50)),
    p95: round(percentile(v, 95)),
    p99: round(percentile(v, 99)),
    p995: round(percentile(v, 99.5)),
    p999: round(percentile(v, 99.9)),
    max: round(v[v.length - 1]),
  }
}

function round(x) {
  if (x === null || x === undefined) return null
  return Math.round(x * 100) / 100
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v))
}

/**
 * 根据统计量推荐阈值。
 *
 * @param {string} key 指标名
 * @param {object} st summarize() 的结果
 * @returns {{warn:number, crit:number, reason:string}|null}
 */
export function recommend(key, st) {
  const rule = RULES[key]
  if (!rule || !st || st.n < 10) return null

  const { kind, floor, ceil } = rule

  if (rule.absolute) {
    // 磁盘类：只涨不跌，分位数没有意义，直接用绝对阈值
    return {
      warn: floor,
      crit: Math.min(ceil, floor + 7),
      reason: `磁盘容量只增不减，用绝对阈值 ${floor}/${Math.min(ceil, floor + 7)}`,
    }
  }

  if (kind === 'satur') {
    // 资源耗尽：以「峰值 + 一点余量」为告警线，但要落在 [floor, ceil] 内
    const peak = st.max ?? st.p99
    // 先算 warn，再把 crit 抬到 warn 之上；ceil 太紧时让 crit = warn 也接受，
    // 但不能出现 crit < warn 这种自相矛盾的组合。
    const warn = clamp(Math.max(peak * 1.02, floor), floor, ceil)
    const crit = clamp(Math.max(warn + 5, peak * 1.05), warn, Math.max(ceil, warn))
    return {
      warn: round(warn),
      crit: round(crit),
      reason: `峰值 ${peak}，留 2% 余量后夹在 [${floor}, ${ceil}]`,
    }
  }

  if (kind === 'util') {
    // 资源打满：基线高是正常的，只在长期贴顶时才值得看。
    // 用 max 而不是 P95——空闲机器的 P95 可能接近 0，而一旦有负载就会冲到高位，
    // 拿 P95 推阈值会得到「永远不会触发」的数字。
    const peak = st.max ?? st.p95 ?? floor
    const warn = clamp(Math.max(peak * 0.98, floor), floor, ceil)
    const crit = clamp(Math.max(warn + 2, ceil), warn, ceil)
    return {
      warn: round(warn),
      crit: round(crit),
      reason: peak >= floor
        ? `峰值 ${peak}，阈值只捕获持续不降`
        : `峰值 ${peak} 低于地板，按 ${floor} 设置`,
    }
  }

  // fault：故障信号，基线只用来判断「有没有异常」。
  // 基线为 0（本机没有 IO 等待、没有重传）时，阈值完全由 floor 决定，
  // 所以 floor 要取「真的算异常」的量级，不能贴着 0。
  const p99 = st.p99 ?? st.max
  const warn = clamp(Math.max((p99 ?? 0) * 1.5, floor), floor, ceil)
  const crit = clamp(Math.max(warn * 2, floor * 2), warn, Math.max(ceil, warn))
  return {
    warn: round(warn),
    crit: round(crit),
    reason: `基线 P99 ${p99}，告警线取 1.5 倍并夹在 [${floor}, ${ceil}]`,
  }
}

/** 从一条采集记录里取某个指标的原始值。 */
function pickValue(key, r) {
  switch (key) {
    case 'cpu.util': return r.cpu?.util
    case 'cpu.iowait': return r.cpu?.iowait
    case 'cpu.steal': return r.cpu?.steal
    case 'load.per_core':
      return r.load?.load1 !== undefined && r.ncpu ? r.load.load1 / r.ncpu : null
    case 'mem.used_pct': return r.mem?.used_pct
    case 'swap.used_pct': return r.mem?.swap_used_pct
    case 'mem.psi_some': return r.psi?.memory?.avg10
    case 'io.psi_some': return r.psi?.io?.avg10
    case 'net.retrans_pct': return r.net?.tcp?.retrans_pct
    case 'gpu.util': return maxOf(r.gpu, 'util_pct')
    case 'gpu.mem_pct': return maxOf(r.gpu, 'mem_used_pct')
    case 'gpu.temp': return maxOf(r.gpu, 'temp_c')
    case 'gpu.power_pct': return maxOf(r.gpu, 'power_pct')
    case 'disk.used_pct': return diskTotalPct(r.disks)
    case 'disk.inode_pct': return maxOf(r.disks, 'inode_pct')
    case 'disk.io_util': return maxOf(Object.values(r.disk_io || {}), 'util')
    case 'disk.io_await': return maxOf(Object.values(r.disk_io || {}), 'await_ms')
    default: return null
  }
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

/** 与看板磁盘卡片同口径：按块设备去重后的合计使用率。 */
function diskTotalPct(disks) {
  if (!Array.isArray(disks) || disks.length === 0) return null
  const byDev = new Map()
  for (const d of disks) {
    if (!d || d.used_pct === null || d.used_pct === undefined) continue
    if (!Number.isFinite(d.total_bytes) || !Number.isFinite(d.used_bytes)) continue
    const k = d.block_dev || d.dev || d.mount
    const prev = byDev.get(k)
    if (!prev || String(d.mount).length < String(prev.mount).length) byDev.set(k, d)
  }
  if (byDev.size === 0) return null
  let total = 0
  let used = 0
  for (const d of byDev.values()) { total += d.total_bytes; used += d.used_bytes }
  return total > 0 ? (used / total) * 100 : null
}

/** 流式读一个 jsonl，只取需要的字段。 */
async function readSlim(path, wantGpu, wantDisks, wantDiskIo) {
  const out = []
  const stream = createReadStream(path, { encoding: 'utf8' })
  const rl = createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const line of rl) {
      if (!line) continue
      let r
      try { r = JSON.parse(line) } catch { continue }
      const slim = {
        ts_ms: r.ts_ms,
        cpu: r.cpu ? { util: r.cpu.util, iowait: r.cpu.iowait, steal: r.cpu.steal } : undefined,
        load: r.load ? { load1: r.load.load1 } : undefined,
        ncpu: r.ncpu,
        mem: r.mem ? { used_pct: r.mem.used_pct, swap_used_pct: r.mem.swap_used_pct } : undefined,
        psi: r.psi ? { memory: r.psi.memory, io: r.psi.io } : undefined,
        net: r.net ? { tcp: r.net.tcp ? { retrans_pct: r.net.tcp.retrans_pct } : undefined } : undefined,
      }
      if (wantGpu && Array.isArray(r.gpu)) {
        slim.gpu = r.gpu.map((g) => ({
          util_pct: g.util_pct, mem_used_pct: g.mem_used_pct,
          temp_c: g.temp_c, power_pct: g.power_pct,
        }))
      }
      if (wantDisks && Array.isArray(r.disks)) {
        slim.disks = r.disks.map((d) => ({
          mount: d.mount, block_dev: d.block_dev, used_pct: d.used_pct,
          inode_pct: d.inode_pct, total_bytes: d.total_bytes, used_bytes: d.used_bytes,
        }))
      }
      if (wantDiskIo && r.disk_io) {
        slim.disk_io = Object.fromEntries(
          Object.entries(r.disk_io).map(([k, v]) => [k, { util: v.util, await_ms: v.await_ms }]),
        )
      }
      out.push(slim)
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
 * 计算基线推荐。
 *
 * 窗口是「固定」的：从 startAt 起，取满 minHours 小时为止，不会随时间滚动。
 * 为什么固定：推荐值应该是稳定的，用户应用之后就不该「莫名其妙」变掉。
 * 机器负载模式变了，由用户主动点「重新采集」来更新。
 *
 * @param {object} opts
 * @param {string} opts.dataDir 数据目录
 * @param {number} opts.startAt 基线起点（毫秒）。缺省用最早一条记录的时间
 * @param {object} [opts.currentThresholds] 当前阈值，用于标出「和现在不同」的项
 * @param {number} [opts.now] 当前时间，测试时可注入
 * @param {number} [opts.minHours] 覆盖基线期长度
 * @param {number} [opts.intervalSeconds] 采集间隔，用于算期望样本数
 */
export async function computeBaseline(opts) {
  const {
    dataDir,
    currentThresholds = {},
    now = Date.now(),
    minHours = BASELINE_MIN_HOURS,
    intervalSeconds = 60,
  } = opts

  const dir = join(dataDir, 'metrics')
  let files = []
  try {
    files = (await readdir(dir)).filter((f) => f.startsWith('metrics-') && f.endsWith('.jsonl')).sort()
  } catch {
    return emptyResult(minHours, now, '还没有任何采集数据')
  }
  if (files.length === 0) {
    return emptyResult(minHours, now, '还没有任何采集数据')
  }

  // 按时间窗口决定读哪些文件：窗口 [startAt, startAt + minHours]，
  // 不是「最近 N 个文件」——后者会让「24 小时基线」实际跨 48 小时。
  const windowEnd = opts.startAt !== undefined && opts.startAt !== null
    ? opts.startAt + minHours * 3600000
    : null
  // 文件名里的日期是本地日期，这里也必须用本地日期去挑，
  // 用 UTC 日期在东八区会漏掉或多算一整天的文件。
  const fromDay = windowEnd === null ? null : localDayOf(Math.max(0, opts.startAt) - 86400000)
  const toDay = windowEnd === null ? null : localDayOf(windowEnd)
  const keep = files.filter((f) => {
    if (fromDay === null) return true
    const m = f.match(/(\d{4}-\d{2}-\d{2})/)
    if (!m) return false
    return m[1] >= fromDay && m[1] <= toDay
  })

  const allRaw = []
  for (const f of keep) {
    const batch = await readSlim(join(dir, f), true, true, true)
    for (const r of batch) allRaw.push(r)
  }
  if (allRaw.length === 0) {
    return emptyResult(minHours, now, '采集文件里没有有效记录')
  }

  // 起点：显式传入优先，否则用最早一条记录
  const sortedTimes = allRaw.map((r) => r.ts_ms).filter((t) => Number.isFinite(t)).sort((a, b) => a - b)
  const startAt = (opts.startAt !== undefined && opts.startAt !== null)
    ? opts.startAt
    : (sortedTimes[0] ?? now)
  const endAt = startAt + minHours * 3600000

  // 严格按时间窗口过滤，左闭右开：
  // [startAt, startAt + 24h)，避免把第 24 小时边界上那条算进「24 小时」里。
  const all = allRaw.filter((r) => r.ts_ms >= startAt && r.ts_ms < endAt)

  const elapsedHours = Math.max(0, (Math.min(now, endAt) - startAt) / 3600000)

  // 期望样本数按「实际采集间隔」算，不按配置值。
  // 配置说 60 秒，实际可能因为定时器调度跑成 120 秒（实测踩到过：
  // 24 小时采了 726 条，按 60 秒算覆盖率只有 50%，其实一条没少）。
  // 用间隔中位数还原真实节奏，覆盖率才反映「有没有中断」而不是「配置对不对」。
  const actualInterval = medianInterval(all, intervalSeconds)

  // 分母要按「已经过去的时长」算，不是完整的 minHours。
  // 否则窗口还没走完时覆盖率会虚低（例如走了 18 小时、采了 1080 条，
  // 拿 1440 当分母会算出 75%，看起来像采集中断）。
  const fullExpected = Math.round((minHours * 3600) / actualInterval)
  const elapsedExpected = Math.round((elapsedHours * 3600) / actualInterval)
  const coverage = elapsedExpected > 0
    ? Math.round((all.length / elapsedExpected) * 1000) / 10
    : 0
  // 就绪 = 时间满了 + 样本数够 + 覆盖率达标（采集器中途停过就重来）
  // 门槛按这台机器的理论样本数推导，不能写死：180 秒间隔的机器 24 小时
  // 只有 480 条，用固定 720 会永远判「样本不足」
  const minSamples = minSamplesFor(fullExpected)
  const ready = elapsedHours >= minHours
    && all.length >= minSamples
    && coverage >= BASELINE_MIN_COVERAGE
  const spanHours = elapsedHours
  const first = all.length > 0 ? all[0].ts_ms : startAt
  const last = all.length > 0 ? all[all.length - 1].ts_ms : startAt

  // 逐指标统计
  const series = {}
  for (const key of Object.keys(RULES)) {
    series[key] = []
  }
  for (const r of all) {
    for (const key of Object.keys(RULES)) {
      const v = pickValue(key, r)
      if (v !== null && v !== undefined && Number.isFinite(v)) series[key].push(v)
    }
  }

  const stats = {}
  const recommendations = {}
  for (const [key, values] of Object.entries(series)) {
    const st = summarize(values)
    if (!st) continue
    stats[key] = st
    const rec = recommend(key, st)
    if (!rec) continue
    const cur = currentThresholds[key] || {}
    recommendations[key] = {
      ...rec,
      label: RULES[key].label,
      unit: RULES[key].unit,
      kind: RULES[key].kind,
      stats: st,
      current: { warn: cur.warn ?? null, crit: cur.crit ?? null },
      changed: cur.warn !== rec.warn || cur.crit !== rec.crit,
    }
  }

  return {
    ready,
    reason: buildReason({ ready, spanHours, minHours, samples: all.length, coverage, minSamples }),
    // 进度信息给看板画进度条
    progress_pct: Math.min(100, Math.round((spanHours / minHours) * 1000) / 10),
    start_at: new Date(startAt).toISOString(),
    end_at: new Date(endAt).toISOString(),
    span_hours: round(spanHours),
    min_hours: minHours,
    samples: all.length,
    // expected_samples 是「按已过时长应有的样本数」，与覆盖率同一口径
    expected_samples: elapsedExpected,
    expected_full: fullExpected,
    // 实际采集间隔：与 expected_samples 同一口径，排查覆盖率异常时看它
    actual_interval_seconds: actualInterval,
    coverage_pct: coverage,
    first_sample: new Date(first).toISOString(),
    last_sample: new Date(last).toISOString(),
    // 这台机器实际需要的样本数（按间隔推导），看板据此显示「门槛按 X 秒推导」
    min_samples: minSamples,
    min_coverage: BASELINE_MIN_COVERAGE,
    stats,
    recommendations,
  }
}

/**
 * 从实际记录里还原采集间隔（秒）。
 *
 * 取相邻记录间隔的中位数：正常采样占绝大多数，中位数就是真实节奏。
 * 少量中断造成的长间隔不会把它拉偏。
 * 记录太少（< 3 条）时无法判断，退回配置值。
 */
export function medianInterval(records, fallbackSeconds = 60) {
  if (!Array.isArray(records) || records.length < 3) return Math.max(1, fallbackSeconds)
  const times = records.map((r) => r.ts_ms).filter((t) => Number.isFinite(t)).sort((a, b) => a - b)
  if (times.length < 3) return Math.max(1, fallbackSeconds)
  const gaps = []
  for (let i = 1; i < times.length; i += 1) {
    const g = times[i] - times[i - 1]
    if (g > 0) gaps.push(g)
  }
  if (gaps.length === 0) return Math.max(1, fallbackSeconds)
  gaps.sort((a, b) => a - b)
  const mid = Math.floor(gaps.length / 2)
  const median = gaps.length % 2 === 1 ? gaps[mid] : (gaps[mid - 1] + gaps[mid]) / 2
  // 至少 1 秒，避免脏数据把分母变成 0
  return Math.max(1, Math.round(median / 1000))
}

/** 用一句话说清当前状态，给看板直接显示。 */
function buildReason({ ready, spanHours, minHours, samples, coverage, minSamples = BASELINE_MIN_SAMPLES }) {
  if (ready) return `已采集 ${spanHours.toFixed(1)} 小时 · ${samples} 个样本 · 覆盖率 ${coverage}%`
  if (spanHours < minHours) {
    return `还需采集 ${(minHours - spanHours).toFixed(1)} 小时`
      + `（已 ${spanHours.toFixed(1)} / ${minHours} 小时）`
  }
  if (samples < minSamples) {
    return `样本不足：${samples} / ${minSamples}`
  }
  return `覆盖率不足：${coverage}%（需要 ${BASELINE_MIN_COVERAGE}%），采集器可能中断过，建议重新采集`
}

function emptyResult(minHours, now, reason) {
  return {
    ready: false,
    reason,
    progress_pct: 0,
    start_at: null,
    end_at: null,
    span_hours: 0,
    samples: 0,
    expected_samples: 0,
    coverage_pct: 0,
    actual_interval_seconds: null,
    first_sample: null,
    last_sample: null,
    min_hours: minHours,
    min_samples: BASELINE_MIN_SAMPLES,
    min_coverage: BASELINE_MIN_COVERAGE,
    stats: {},
    recommendations: {},
  }
}

/** 相邻两条采集记录间隔超过这么久，就认为采集中断过。 */
/**
 * 中断判定：单次超过 3 小时，或累计超过 5 小时，就认为采集被打断过。
 *
 * 为什么两个都要：
 *   - 单次阈值管「真停机」：关机一夜、停用一下午，一次就够长。
 *   - 累计阈值管「多次小中断」：一天重启十次，每次 40 分钟，单看都不到 3 小时，
 *     但加起来 6 小时，覆盖率掉到 75%，基线照样完不成。
 * 5 小时对应覆盖率 79%，正好卡在 80% 的门槛下方。
 */
/**
 * 检测到采集中断后该做什么。
 *
 * 三种结果：
 *   'none'        不用处理（没有中断，或基线已应用/已忽略）
 *   'mark-stale'  已经出过结果：保留推荐值，只标记可能过时
 *   'restart'     还在采集期：这段窗口不可用，重新计时
 *
 * 之所以把判断抽成纯函数：这段逻辑踩过坑——已完成的基线被之后的中断
 * 清空，用户辛苦等 24 小时的推荐值一夜之间消失。现在有测试守着。
 */
export function baselineInterruptionAction(bs, gaps) {
  if (!bs || !bs.startAt) return 'none'
  if (bs.status === 'applied' || bs.status === 'dismissed') return 'none'
  if (!gaps || !gaps.interrupted) return 'none'
  if (bs.status === 'ready' || bs.result?.ready) return 'mark-stale'
  return 'restart'
}

export const BASELINE_GAP_MS = 3 * 60 * 60 * 1000
export const BASELINE_TOTAL_GAP_MS = 5 * 60 * 60 * 1000

/**
 * 统计一组采样时间戳里的中断情况。
 *
 * 插件停用时定时器被销毁，采集停止，但基线窗口的起点留在 state.json 里。
 * 重新启用后那段空档补不回来，覆盖率永远不够，基线会一直卡在 collecting。
 *
 * 关键难点是区分「正常采样间隔」和「真的断了」：
 * 一天重启 20 次、每次只停 1 分钟，如果按固定阈值扣减，
 * 重启前后的记录间隔（可能一小时）会被算成中断，累计出十几个小时。
 *
 * 做法是用中位数识别正常间隔：正常采样占绝大多数，中位数就是它（60 或 120 秒）。
 * 只有超过中位数 3 倍的间隔才算一次中断，重启那点时间不会被计入。
 *
 * 返回 { maxGap, totalGap, interrupted, median }。
 */
export function analyzeSamplingGaps(times, opts = {}) {
  const maxThreshold = opts.maxGapMs ?? BASELINE_GAP_MS
  const totalThreshold = opts.totalGapMs ?? BASELINE_TOTAL_GAP_MS
  const result = { maxGap: 0, totalGap: 0, interrupted: false, median: 0 }
  if (!Array.isArray(times) || times.length < 3) return result

  const sorted = [...times].filter((t) => Number.isFinite(t)).sort((a, b) => a - b)
  const gaps = []
  for (let i = 1; i < sorted.length; i += 1) {
    const gap = sorted[i] - sorted[i - 1]
    gaps.push(gap)
    result.maxGap = Math.max(result.maxGap, gap)
  }
  if (gaps.length === 0) return result

  // 中位数 = 正常采样间隔
  const sortedGaps = [...gaps].sort((a, b) => a - b)
  const mid = Math.floor(sortedGaps.length / 2)
  const median = sortedGaps.length % 2 === 1
    ? sortedGaps[mid]
    : Math.round((sortedGaps[mid - 1] + sortedGaps[mid]) / 2)
  result.median = median

  // 只有明显超过正常间隔的才算中断：低于 3 倍中位数的一律忽略，
  // 这样「重启 1 分钟」不会被当成中断，「停用 2 小时」才会。
  const outlierFactor = opts.outlierFactor ?? 3
  const cutoff = Math.max(median * outlierFactor, opts.minGapMs ?? 5 * 60 * 1000)
  for (const gap of gaps) {
    if (gap > cutoff) result.totalGap += gap
  }

  result.interrupted = result.maxGap > maxThreshold || result.totalGap > totalThreshold
  return result
}

/** 最长的一次空档（毫秒）。保留给只需要看单次中断的调用方。 */
export function maxSamplingGap(times) {
  return analyzeSamplingGaps(times).maxGap
}

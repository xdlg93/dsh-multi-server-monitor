/**
 * 告警引擎：阈值判定、状态机、事件快照、推送。
 *
 * 设计要点：
 *   - 状态机持久化到 state.json，插件重载不丢「已经告警过」的记忆。
 *   - 连续 N 次超阈值才触发（默认 5 次 ≈ 5 分钟），避免毛刺误报。
 *   - 回滞带：降到 (阈值 - 回滞) 以下才算恢复，避免在阈值附近抖动。
 *   - 每日上限：默认不限制，用户可配；超限的事件照常记日志与快照，只是不推送。
 *   - 推送失败不影响采集，错误写进日志。
 */

import { readFile, writeFile, mkdir, readdir, unlink } from 'node:fs/promises'
import { raidMetrics } from './raid.js'
import { vnstatMetrics, formatBytesBinary, formatBytesDecimal } from './vnstat.js'
import { join } from 'node:path'

export const DEFAULT_THRESHOLDS = {
  'cpu.util': { warn: 85, crit: 95 },
  'cpu.iowait': { warn: 10, crit: 25 },
  'cpu.steal': { warn: 3, crit: 10 },
  'load.per_core': { warn: 1.0, crit: 2.0 },
  'mem.used_pct': { warn: 85, crit: 95 },
  'mem.psi_some': { warn: 10, crit: 25 },
  'io.psi_some': { warn: 10, crit: 25 },
  'swap.used_pct': { warn: 25, crit: 60 },
  'net.retrans_pct': { warn: 0.5, crit: 2.0 },
  'gpu.util': { warn: 95, crit: 100 },
  'gpu.mem_pct': { warn: 97, crit: 99 },
  'gpu.temp': { warn: 80, crit: 88 },
  'gpu.power_pct': { warn: 95, crit: 100 },
  'disk.used_pct': { warn: 85, crit: 92 },
  'disk.inode_pct': { warn: 85, crit: 92 },
  'disk.io_util': { warn: 80, crit: 95 },
  'disk.io_await': { warn: 20, crit: 100 },
  // RAID 健康：降级和坏盘是「已经出事」，任意值即严重；
  // 重建和温度是「可能出事」，用 warning。
  // for_samples: 1 —— 坏盘是离散事件，不是抖动的仪表值，等 5 个样本没有意义
  // hysteresis_pct: 0 —— 0/1 指标上的百分比滞回永远不成立（0 < 1-5 恒为假），
  //                      不设 0 的话告警永远不会恢复
  // notify_recovery: true —— 换盘/重建完成是重要事件，恢复要推
  'raid.vd_degraded': { warn: 1, crit: 1, for_samples: 1, hysteresis_pct: 0, notify_recovery: true },
  'raid.pd_failed': { warn: 1, crit: 1, for_samples: 1, hysteresis_pct: 0, notify_recovery: true },
  'raid.rebuild_active': { warn: 1, crit: null, for_samples: 1, hysteresis_pct: 0, notify_recovery: true },
  'raid.temp': { warn: 60, crit: 75, notify_recovery: true },
  // 流量配额：按已用百分比告警；估算值只在看板展示，不拿来触发（月初估算噪声大）
  'traffic.quota_pct': { warn: 80, crit: 95 },
}

export const METRIC_LABELS = {
  'cpu.util': 'CPU 使用率',
  'cpu.iowait': 'IO 等待',
  'cpu.steal': 'CPU 被抢',
  'load.per_core': '负载/核',
  'mem.used_pct': '内存使用率',
  'mem.psi_some': '内存压力',
  'io.psi_some': 'IO 压力',
  'swap.used_pct': 'Swap 使用率',
  'net.retrans_pct': 'TCP 重传率',
  'gpu.util': 'GPU 利用率',
  'gpu.mem_pct': 'GPU 显存',
  'gpu.temp': 'GPU 温度',
  'gpu.power_pct': 'GPU 功耗',
  'disk.used_pct': '磁盘使用率',
  'disk.inode_pct': 'inode 使用率',
  'disk.io_util': '磁盘繁忙度',
  'disk.io_await': '磁盘等待',
  'raid.vd_degraded': 'RAID 虚拟盘降级',
  'raid.pd_failed': 'RAID 坏盘',
  'raid.rebuild_active': 'RAID 重建中',
  'raid.temp': 'RAID 控制器温度',
  'traffic.quota_pct': '流量配额',
}

/** 哪类指标去看哪个归因维度。 */
const ATTR_FIELD = {
  'cpu.util': 'cpu_units',
  'cpu.iowait': 'cpu_units',
  'load.per_core': 'cpu_units',
  'mem.used_pct': 'mem_units',
  'mem.psi_some': 'mem_units',
  'swap.used_pct': 'mem_units',
  'gpu.util': 'gpu_units',
  'gpu.mem_pct': 'gpu_units',
  'gpu.temp': 'gpu_units',
  'gpu.power_pct': 'gpu_units',
}

const ATTR_VALUE = {
  cpu_units: 'cpu_cores',
  mem_units: 'mem_bytes',
  gpu_units: 'gpu_mem_mb',
}

export function baseName(key) {
  return key.split('[', 1)[0]
}

export function objectOf(key) {
  if (!key.includes('[') || !key.endsWith(']')) return null
  return key.slice(key.indexOf('[') + 1, -1)
}

/** 精确匹配优先，其次用 base 名做默认。 */
export function thresholdFor(key, thresholds) {
  return thresholds[key] ?? thresholds[baseName(key)] ?? null
}

/**
 * 把一条采集记录摊平成 [key, value, ctx] 列表。
 * key 与 thresholds 的键一一对应。
 */
export function extractMetrics(rec) {
  const out = []
  const add = (key, val, ctx = {}) => {
    if (val === null || val === undefined) return
    const n = Number(val)
    if (!Number.isFinite(n)) return
    out.push([key, n, ctx])
  }

  const cpu = rec.cpu || {}
  add('cpu.util', cpu.util)
  add('cpu.iowait', cpu.iowait)
  add('cpu.steal', cpu.steal)

  const ld = rec.load || {}
  const ncpu = rec.ncpu || 1
  if (ld.load1 !== undefined && ld.load1 !== null) add('load.per_core', ld.load1 / ncpu)

  const psi = rec.psi || {}
  if (psi.memory) add('mem.psi_some', psi.memory.avg10)
  if (psi.io) add('io.psi_some', psi.io.avg10)

  const mem = rec.mem || {}
  add('mem.used_pct', mem.used_pct)

  // RAID 健康：降级/失败盘立即告警，重建与温度用 warning。
  // 没有 RAID 数据时 raidMetrics 返回空数组，不影响其他指标。
  for (const [key, val, ctx] of raidMetrics(rec.raid)) add(key, val, ctx)
  // 流量配额（vnstat）：只配置了配额且读到数据时才产生
  for (const [key, val, ctx] of vnstatMetrics(rec.traffic)) add(key, val, ctx)
  add('swap.used_pct', mem.swap_used_pct)

  for (const d of rec.disks || []) {
    add(`disk.used_pct[${d.mount}]`, d.used_pct, { mount: d.mount })
    add(`disk.inode_pct[${d.mount}]`, d.inode_pct, { mount: d.mount })
  }

  for (const [dev, io] of Object.entries(rec.disk_io || {})) {
    add(`disk.io_util[${dev}]`, io.util, { device: dev })
    add(`disk.io_await[${dev}]`, io.await_ms, { device: dev })
  }

  const tcp = rec.net?.tcp
  if (tcp) add('net.retrans_pct', tcp.retrans_pct)

  for (const g of rec.gpu || []) {
    add(`gpu.util[${g.index}]`, g.util_pct, { gpu: g.index })
    add(`gpu.mem_pct[${g.index}]`, g.mem_used_pct, { gpu: g.index })
    add(`gpu.temp[${g.index}]`, g.temp_c, { gpu: g.index })
    add(`gpu.power_pct[${g.index}]`, g.power_pct, { gpu: g.index })
  }

  return out
}

function nowIso() {
  return new Date().toISOString()
}

function todayKey() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

// ---------------------------------------------------------------------------
// 状态持久化
// ---------------------------------------------------------------------------

export async function loadState(dir) {
  const p = join(dir, 'state.json')
  try {
    const raw = await readFile(p, 'utf8')
    const st = JSON.parse(raw)
    return {
      version: 1,
      alerts: st.alerts || {},
      push_log: st.push_log || [],
      retrans_window: st.retrans_window || [],
      // 基线状态：collecting | ready | applied | dismissed
      // startAt 是固定窗口的起点，只有用户点「重新采集」才会变
      baseline: st.baseline || null,
    }
  } catch {
    return { version: 1, alerts: {}, push_log: [], retrans_window: [], baseline: null }
  }
}

/** 原子写：先写临时文件再 rename，避免进程被杀时留下半个 JSON。 */
export async function saveState(dir, st) {
  await mkdir(dir, { recursive: true })
  const p = join(dir, 'state.json')
  const tmp = `${p}.tmp`
  await writeFile(tmp, JSON.stringify(st, null, 1), 'utf8')
  const { rename } = await import('node:fs/promises')
  await rename(tmp, p)
}

// ---------------------------------------------------------------------------
// TCP 重传率：滑动窗口
// ---------------------------------------------------------------------------

export const RETRANS_WINDOW = 15
export const RETRANS_MIN_SEGS = 1000

/**
 * 用滑动窗口算 TCP 重传率。
 *
 * 不能用单次采样比率：60 秒内可能只发出 20 个包、其中 19 个重传，
 * 单次比率就是 95%，但全天真实重传率可能只有 0.09%。
 * 分母不足 1000 时不判定，避免小流量时段的噪声被放大。
 */
export function rollingRetrans(st, tcp) {
  if (!tcp) return null
  const segs = Number(tcp.out_segs) || 0
  const retr = Number(tcp.retrans_segs) || 0
  if (segs <= 0 && retr <= 0) return null
  const win = st.retrans_window || []
  win.push([segs, retr])
  st.retrans_window = win.slice(-RETRANS_WINDOW)
  const tot = st.retrans_window.reduce((a, [s]) => a + s, 0)
  if (tot < RETRANS_MIN_SEGS) return null
  const r = st.retrans_window.reduce((a, [, x]) => a + x, 0)
  return Math.round(r * 10000 / tot) / 10000
}

// ---------------------------------------------------------------------------
// 判定
// ---------------------------------------------------------------------------

/**
 * 返回 { firing, recovered }。
 * firing 里的每一项都已通过「连续 N 次」门限。
 */
export function evaluate(rec, config, st) {
  const cfg = config.alert || {}
  const thresholds = config.thresholds || DEFAULT_THRESHOLDS
  const forSamples = Math.max(1, Number(cfg.for_samples ?? 5))
  const hysteresis = Number(cfg.hysteresis_pct ?? 5)
  const cooldownMs = Number(cfg.cooldown_minutes ?? 120) * 60000
  const now = Date.now()

  const firing = []
  const recovered = []
  const alerts = st.alerts

  for (const [key, value, ctx] of extractMetrics(rec)) {
    const th = thresholdFor(key, thresholds)
    if (!th) continue
    const { warn, crit } = th
    if (warn === null && crit === null) continue
    const recordOnly = Boolean(th.record_only)
    // 单项可覆盖全局策略：离散事件（坏盘）不该等 5 个样本，
    // 0/1 指标也不该用百分比滞回
    const needSamples = Math.max(1, Number(th.for_samples ?? forSamples))
    const hyst = Number(th.hysteresis_pct ?? hysteresis)

    let level = null
    let limit = null
    if (crit !== null && crit !== undefined && value >= crit) {
      level = 'critical'
      limit = crit
    } else if (warn !== null && warn !== undefined && value >= warn) {
      level = 'warning'
      limit = warn
    }

    let e = alerts[key]
    if (!e) {
      e = { consecutive: 0, state: 'ok', level: null, since: null, last_value: null, last_push: null }
      alerts[key] = e
    }

    if (level !== null) {
      e.consecutive = (e.consecutive || 0) + 1
      e.last_value = value
      e.last_limit = limit

      const cooled = !e.last_push || (now - new Date(e.last_push).getTime()) >= cooldownMs

      if (e.state === 'ok' && e.consecutive >= needSamples) {
        e.state = 'firing'
        e.level = level
        e.since = e.since || nowIso()
        if (cooled) firing.push({ key, level, value, limit, since: e.since, ctx, escalated: false, record_only: recordOnly })
      } else if (e.state === 'firing' && level === 'critical' && e.level === 'warning') {
        // warning → critical 升级
        e.level = 'critical'
        if (cooled) firing.push({ key, level, value, limit, since: e.since, ctx, escalated: true, record_only: recordOnly })
      }
    } else {
      e.consecutive = 0
      e.last_value = value
      if (e.state === 'firing') {
        const base = e.last_limit ?? warn ?? crit ?? 0
        if (value < base - hyst) {
          recovered.push({
            key, value, limit: base, since: e.since, level: e.level,
            // 记录但不推送的指标，恢复也只写日志，不发恢复通知
            notify: Boolean(th.notify_recovery ?? cfg.notify_recovery) && !recordOnly,
            record_only: recordOnly,
          })
          e.state = 'ok'
          e.level = null
          e.since = null
        }
      }
    }
  }

  return { firing, recovered }
}

// ---------------------------------------------------------------------------
// 归因
// ---------------------------------------------------------------------------

/** RAID 状态的中文说法，和看板保持一致。 */
const RAID_STATE_ZH = {
  Optimal: '正常',
  Degraded: '降级',
  'Partially Degraded': '部分降级',
  Offline: '离线',
  Rebuild: '重建中',
  Recovery: '恢复中',
}

/**
 * RAID 告警的归因：说清「哪一组阵列、哪一块盘」。
 *
 * 返回结构和进程归因保持一致（units + single_cause），
 * 这样推送与事故记录的渲染逻辑不用分叉。
 */
export function attributeRaid(rec, base) {
  const raid = rec?.raid || null
  const units = []
  const add = (name, detail, value) => units.push({ unit: 'raid', name, type: 'raid', value, detail })

  if (base === 'raid.pd_failed' && raid) {
    const pd = raid.physical || {}
    // 有具体盘号就逐个列出，没有就给总数
    const bad = (raid.failed_drives || [])
    if (bad.length) {
      for (const d of bad.slice(0, 5)) add(d, '离线', 1)
    } else {
      add(`${pd.failed || 0} 块盘离线`, `${pd.online ?? '?'} / ${pd.total ?? '?'} 在线`, pd.failed || 0)
    }
  } else if (base === 'raid.vd_degraded' && raid) {
    for (const v of (raid.vds || [])) {
      if (v.state && v.state !== 'Optimal') {
        const name = v.name || `${v.dg}/${v.vd}`
        add(name, RAID_STATE_ZH[v.state] || v.state, 1)
      }
    }
    if (units.length === 0) add('虚拟盘异常', '状态非 Optimal', 1)
  } else if (base === 'raid.rebuild_active' && raid) {
    const pct = raid.physical?.rebuild_pct
    add('重建中', pct === null || pct === undefined ? '进度未知' : `${pct}%`, pct ?? 0)
  } else if (base === 'raid.temp' && raid) {
    add('控制器', `${raid.temp_c}°C`, raid.temp_c ?? 0)
  } else {
    add('RAID', base, 0)
  }

  return {
    field: 'raid',
    value_field: 'value',
    units: units.slice(0, 5),
    top_share_pct: null,
    single_cause: units.length === 1,
  }
}

/**
 * 为一个告警找出「谁导致的」。
 * 返回 { units, top_share_pct, single_cause }。
 * 单一主因 < 40% 时不硬编一个背锅的。
 */
/**
 * 流量配额告警的归因：说清网卡、已用/配额与估算。
 * 与 RAID 一样，和进程无关，不能落到 cpu_units 上。
 */
export function attributeTraffic(rec) {
  const tr = rec?.traffic || {}
  const dir = tr.direction === 'rx' ? '入站' : tr.direction === 'total' ? '合计' : '出站'
  const used = tr.used_bytes
  const quota = tr.quota_bytes
  const est = tr.estimate_bytes
  let detail = ''
  // 实际流量（已用与预估）使用 vnstat 的二进制单位；
  // 配额本身仍按云厂商计费口径（十进制）显示。
  if (quota) {
    detail = `${dir} ${formatBytesBinary(used)} / ${formatBytesDecimal(quota)}`
    if (est !== null && est !== undefined) {
      detail += ` · 预估月底 ${formatBytesBinary(est)}`
    }
  } else if (used !== null && used !== undefined) {
    detail = `${dir} ${formatBytesBinary(used)}`
  }
  const units = [{
    unit: 'traffic',
    name: tr.interface || '流量',
    type: 'traffic',
    value: tr.quota_pct ?? 0,
    detail,
  }]
  return {
    field: 'traffic',
    value_field: 'value',
    units,
    top_share_pct: null,
    single_cause: true,
  }
}

export function attribute(rec, key) {
  const base = baseName(key)
  // RAID 类告警和进程无关：坏盘不是 python3 干的。
  // 直接返回阵列/磁盘位置，别让它落到 cpu_units 上。
  if (base.startsWith('raid.')) return attributeRaid(rec, base)
  if (base.startsWith('traffic.')) return attributeTraffic(rec)
  const field = ATTR_FIELD[base] || 'cpu_units'
  let units = rec.attr?.[field] || []
  const obj = objectOf(key)

  // GPU 类只看占用该卡的进程
  if (field === 'gpu_units' && obj !== null) {
    const idx = Number(obj)
    if (Number.isFinite(idx)) {
      units = units.filter((u) => (u.gpu_indexes || []).includes(idx))
    }
  }

  const valueField = ATTR_VALUE[field] || 'cpu_cores'
  const picked = units.slice(0, 5).map((u) => ({
    unit: u.unit,
    name: u.name,
    type: u.type,
    value: Number(u[valueField]) || 0,
    image: u.image,
    pids: (u.pids || []).slice(0, 5),
  }))
  const total = units.reduce((a, u) => a + (Number(u[valueField]) || 0), 0)
  const topShare = picked.length && total > 0
    ? Math.round(picked[0].value * 1000 / total) / 10
    : null

  return {
    field,
    value_field: valueField,
    units: picked,
    top_share_pct: topShare,
    single_cause: topShare !== null && topShare >= 40,
  }
}

// ---------------------------------------------------------------------------
// 事件快照与日志
// ---------------------------------------------------------------------------

export async function writeIncident(dir, rec, alert, attr, context) {
  const d = new Date()
  const p2 = (n) => String(n).padStart(2, '0')
  const dayDir = join(dir, 'incidents', String(d.getFullYear()), p2(d.getMonth() + 1), p2(d.getDate()))
  await mkdir(dayDir, { recursive: true })
  const safe = alert.key.replace(/[/[\]]/g, '_')
  const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-`
    + `${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`
  const name = `INC-${stamp}-${safe}.json`
  const payload = {
    incident_id: name.replace(/\.json$/, ''),
    created_at: nowIso(),
    alert,
    attribution: attr,
    context,
    snapshot: rec,
  }
  const path = join(dayDir, name)
  await writeFile(path, JSON.stringify(payload, null, 1), 'utf8')
  return path
}

export async function appendLog(dir, line) {
  await mkdir(dir, { recursive: true })
  const { appendFile } = await import('node:fs/promises')
  await appendFile(join(dir, 'events.log'), `${line}\n`, 'utf8')
}

// ---------------------------------------------------------------------------
// 消息渲染
// ---------------------------------------------------------------------------

function fmt(v) {
  if (v === null || v === undefined || Number.isNaN(v)) return '—'
  const n = Number(v)
  if (Math.abs(n) >= 100) return String(Math.round(n))
  return String(Math.round(n * 100) / 100)
}

/** 渲染推送正文。控制在 600 字内，一条看完。 */
/**
 * 恢复通知。
 *
 * 只推那些标了 notify 的项：换盘、重建完成值得知道，
 * CPU 从 90% 掉回 40% 不值得半夜发一条。
 */
export function renderRecoveryMessage(recovered, host) {
  if (!recovered || recovered.length === 0) return null
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  const when = `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
  const lines = [`✅ [${host}] 已恢复  ${when}`]
  for (const r of recovered.slice(0, 6)) {
    const label = METRIC_LABELS[baseName(r.key)] || r.key
    const held = r.since ? Math.round((Date.now() - new Date(r.since).getTime()) / 60000) : null
    lines.push(`   ${label}  当前 ${fmt(r.value)}${held !== null ? `（持续 ${held} 分钟）` : ''}`)
  }
  if (recovered.length > 6) lines.push(`   …另有 ${recovered.length - 6} 项`)
  return lines.join('\n')
}

export function renderMessage(firing, attrs, host) {
  const rank = { critical: 2, warning: 1 }
  const sorted = [...firing].sort((a, b) => rank[b.level] - rank[a.level])
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  const when = `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`

  const lines = [`🚨 [${host}] 服务器告警  ${when}`]
  for (const a of sorted.slice(0, 4)) {
    const label = METRIC_LABELS[baseName(a.key)] || a.key
    const obj = objectOf(a.key)
    const icon = a.level === 'critical' ? '🔴' : '🟠'
    const lvl = a.level === 'critical' ? '严重' : '警告'
    lines.push(`${icon} ${label}${obj ? ` ${obj}` : ''}  ${fmt(a.value)}（阈值 ${fmt(a.limit)}，${lvl}）`)

    const at = attrs[a.key]
    const u = at?.units?.[0]
    if (at?.field === 'raid' || at?.field === 'traffic') {
      // RAID / 流量的「谁」是位置或网卡，不是进程
      const parts = (at.units || []).slice(0, 3).map((x) => `${x.name}${x.detail ? `（${x.detail}）` : ''}`)
      if (parts.length) lines.push(`   位置：${parts.join('、')}`)
      continue
    }
    if (u) {
      if (at.single_cause) {
        let s = `   主因：${u.name}`
        if (u.image) s += ` [${u.image}]`
        lines.push(`${s}  占 ${at.top_share_pct}%`)
      } else {
        const names = at.units.slice(0, 3).map((x) => x.name).join('、')
        lines.push(`   多源：${names}`)
      }
    }
  }
  if (sorted.length > 4) lines.push(`   …另有 ${sorted.length - 4} 项`)
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// 保留策略
// ---------------------------------------------------------------------------

/** 删除超过保留期的采集记录。 */
export async function purgeMetrics(dir, days) {
  if (!days || days <= 0) return { deleted: 0 }
  const root = join(dir, 'metrics')
  let files
  try {
    files = await readdir(root)
  } catch {
    return { deleted: 0 }
  }
  const cutoff = Date.now() - days * 86400000
  let deleted = 0
  for (const f of files) {
    const m = f.match(/(\d{4}-\d{2}-\d{2})/)
    if (!m) continue
    const t = new Date(`${m[1]}T00:00:00Z`).getTime()
    if (!Number.isFinite(t) || t >= cutoff) continue
    try {
      await unlink(join(root, f))
      deleted += 1
    } catch {
      // 忽略单个文件删除失败
    }
  }
  return { deleted }
}

/** 删除超过保留期的事件快照。 */
export async function purgeIncidents(dir, days) {
  if (!days || days <= 0) return { deleted: 0 }
  const root = join(dir, 'incidents')
  const cutoff = Date.now() - days * 86400000
  let deleted = 0
  async function walk(path, depth) {
    if (depth > 4) return
    let entries
    try {
      entries = await readdir(path, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const full = join(path, e.name)
      if (e.isDirectory()) {
        await walk(full, depth + 1)
        continue
      }
      const m = e.name.match(/INC-(\d{4})(\d{2})(\d{2})-/)
      if (!m) continue
      const t = new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00Z`).getTime()
      if (!Number.isFinite(t) || t >= cutoff) continue
      try {
        await unlink(full)
        deleted += 1
      } catch {
        // 忽略
      }
    }
  }
  await walk(root, 0)
  return { deleted }
}

/** events.log 超限时轮转。 */
export async function rotateLog(dir, maxBytes = 10 * 1024 * 1024, keep = 5) {
  const { stat, rename, unlink } = await import('node:fs/promises')
  const log = join(dir, 'events.log')
  try {
    const st = await stat(log)
    if (st.size < maxBytes) return false
  } catch {
    return false
  }
  try {
    await unlink(`${log}.${keep}`)
  } catch {
    // 不存在就算了
  }
  for (let i = keep - 1; i >= 1; i -= 1) {
    try {
      await rename(`${log}.${i}`, `${log}.${i + 1}`)
    } catch {
      // 跳过不存在的
    }
  }
  try {
    await rename(log, `${log}.1`)
    return true
  } catch {
    return false
  }
}

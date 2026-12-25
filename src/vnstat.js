/**
 * 通用出站流量统计（vnstat）。
 *
 * 数据来自 vnstat 2.x 的 JSON 输出（精确字节数），估算行来自 `vnstat -m/-d`
 * 的文本输出——JSON 里没有 `estimated` 字段，只能从文本里取。
 *
 * 约定与 host.js 一致：失败返回 null，不抛错；没装 vnstat 的机器什么都不产生。
 *
 * 形状：
 *   readVnstat() -> {
 *     interface, created_at_ms, updated_at_ms, created_local, updated_local,
 *     totals: { rx, tx },
 *     months: [{ month, ts_ms, rx, tx, avg_bps }],
 *     days:   [{ date, ts_ms, rx, tx, avg_bps }],
 *     five:   [{ date, time, ts_ms, rx, tx, avg_bps }],
 *     estimate: { month: { rx, tx, total } | null, day: ... | null },
 *   }
 *   summarizeTraffic(data, config, now) -> 精简摘要（配额百分比、当月/当日/估算）
 */


/** vnstat 数据库默认每 5 分钟更新一次；超过这个间隔才重新拉。 */
export const VNSTAT_TTL_MS = 5 * 60 * 1000

/** vnstat 输出的 5 分钟速率窗口。 */
const FIVE_MIN_SEC = 300
const DAY_SEC = 86400

const DEFAULT_TRAFFIC = { quota: '', direction: 'tx', resetDay: 1, interface: '' }
const DIRECTIONS = ['tx', 'rx', 'total']

/** 把 vnstat 的 "33.45 GiB" 或配置里的 "2TB" 换算成字节。 */
export function parseSize(input) {
  if (typeof input === 'number' && Number.isFinite(input)) return input
  if (typeof input !== 'string') return null
  const s = input.trim().replace(/,/g, '')
  if (!s) return null
  const m = /^([0-9]+(?:\.[0-9]+)?)\s*([A-Za-z]*)$/.exec(s)
  if (!m) return null
  const n = Number(m[1])
  if (!Number.isFinite(n)) return null
  const rawUnit = (m[2] || 'B').toLowerCase()
  const decimal = { b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12, pb: 1e15 }
  const binary = { kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4, pib: 1024 ** 5 }
  // 只写 K / M / G / T 时按二进制（运维里常见写法）；带 B 的 KB/MB 按十进制
  const short = { k: 1024, m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4, p: 1024 ** 5 }
  const mult = binary[rawUnit] ?? decimal[rawUnit] ?? short[rawUnit]
  if (!mult) return null
  return Math.round(n * mult)
}

/** 字节 → 二进制单位（与 vnstat 输出口径一致）。 */
export function formatBytesBinary(bytes, digits = 2) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n < 0) return '—'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
  let v = n
  let i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1 }
  if (i === 0) return `${Math.round(v)} B`
  const fixed = v.toFixed(digits).replace(/\.?0+$/, '')
  return `${fixed} ${units[i]}`
}

/** 字节 → 十进制单位（配额的云厂商计费口径）。 */
export function formatBytesDecimal(bytes, digits = 2) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n < 0) return '—'
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
  let v = n
  let i = 0
  while (v >= 1000 && i < units.length - 1) { v /= 1000; i += 1 }
  if (i === 0) return `${Math.round(v)} B`
  const fixed = v.toFixed(digits).replace(/\.?0+$/, '')
  return `${fixed} ${units[i]}`
}

/**
 * 解析 `vnstat --json a` 的输出。
 * 传 name 时选对应接口；不传取第一个接口。
 */
export function parseVnstatJson(text, name) {
  if (typeof text !== 'string' || !text.trim()) return null
  let doc
  try {
    doc = JSON.parse(text)
  } catch {
    return null
  }
  const list = Array.isArray(doc?.interfaces) ? doc.interfaces : []
  if (list.length === 0) return null
  const iface = (name && list.find((i) => i?.name === name)) || list[0]
  const traffic = iface?.traffic || {}

  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)
  const pad = (n) => String(n).padStart(2, '0')
  const dateStr = (d) => (d?.date
    ? `${d.date.year}-${pad(d.date.month)}-${pad(d.date.day)}`
    : null)
  const dateTimeStr = (d) => (d?.date
    ? `${dateStr(d)}${d.time ? ` ${pad(d.time.hour)}:${pad(d.time.minute)}` : ''}`
    : null)
  const tsMs = (v) => (Number.isFinite(Number(v)) ? Number(v) * 1000 : null)

  const createdMs = tsMs(iface?.created?.timestamp)
  const updatedMs = tsMs(iface?.updated?.timestamp)

  const months = (Array.isArray(traffic.month) ? traffic.month : []).map((m) => {
    const ts = tsMs(m.timestamp)
    return {
      month: m.date ? `${m.date.year}-${pad(m.date.month)}` : null,
      ts_ms: ts,
      rx: num(m.rx),
      tx: num(m.tx),
    }
  }).filter((m) => m.month).sort((a, b) => (a.ts_ms || 0) - (b.ts_ms || 0))

  const days = (Array.isArray(traffic.day) ? traffic.day : []).map((d) => ({
    date: dateStr(d),
    ts_ms: tsMs(d.timestamp),
    rx: num(d.rx),
    tx: num(d.tx),
  })).filter((d) => d.date).sort((a, b) => (a.ts_ms || 0) - (b.ts_ms || 0))

  const five = (Array.isArray(traffic.fiveminute) ? traffic.fiveminute : []).map((f) => ({
    date: dateStr(f),
    time: f.time ? `${pad(f.time.hour)}:${pad(f.time.minute)}` : null,
    ts_ms: tsMs(f.timestamp),
    rx: num(f.rx),
    tx: num(f.tx),
  })).filter((f) => f.date).sort((a, b) => (a.ts_ms || 0) - (b.ts_ms || 0))

  // 平均速率：与 vnstat 同口径——总字节 × 8 / 该时间段实际跨度。
  // 当前月从数据库创建（若在本月）或月初算起；当前日从当天 0 点算起。
  for (let i = 0; i < months.length; i += 1) {
    const m = months[i]
    const isLast = i === months.length - 1
    const nextTs = months[i + 1]?.ts_ms
    let end = isLast ? updatedMs : nextTs
    if (!end) end = m.ts_ms + 30 * DAY_SEC * 1000
    let start = m.ts_ms
    if (isLast && createdMs && createdMs > start) start = createdMs
    const span = Math.max(1, (end - start) / 1000)
    m.avg_bps = Math.round(((m.rx + m.tx) * 8) / span)
  }
  for (let i = 0; i < days.length; i += 1) {
    const d = days[i]
    const isLast = i === days.length - 1
    const span = isLast && updatedMs
      ? Math.max(1, (updatedMs - d.ts_ms) / 1000)
      : DAY_SEC
    d.avg_bps = Math.round(((d.rx + d.tx) * 8) / span)
  }
  for (const f of five) {
    f.avg_bps = Math.round(((f.rx + f.tx) * 8) / FIVE_MIN_SEC)
  }

  return {
    interface: iface.name || name || null,
    created_at_ms: createdMs,
    updated_at_ms: updatedMs,
    created_local: dateStr(iface?.created),
    updated_local: dateTimeStr(iface?.updated),
    totals: {
      rx: num(traffic.total?.rx),
      tx: num(traffic.total?.tx),
    },
    months,
    days,
    five,
  }
}

const UNIT_RE = /([0-9]+(?:\.[0-9]+)?)\s*([KMGTPE]?i?B)/i

/**
 * 解析 `vnstat -m` / `vnstat -d` 最后一行 estimated。
 * 例：`estimated     33.45 GiB |   34.18 GiB |   67.63 GiB |`
 */
export function parseVnstatEstimate(text) {
  if (typeof text !== 'string' || !text) return null
  const clean = text.replace(/\x1b\[[0-9;]*m/g, '')
  const line = clean.split('\n').map((l) => l.trim()).find((l) => /^estimated\b/i.test(l))
  if (!line) return null
  const parts = line.split('|')
  const pick = (idx) => {
    const seg = parts[idx]
    if (!seg) return null
    const m = UNIT_RE.exec(seg)
    return m ? parseSize(`${m[1]} ${m[2]}`) : null
  }
  const rx = pick(0)
  const tx = pick(1)
  const total = pick(2)
  if (rx === null && tx === null && total === null) return null
  return { rx, tx, total }
}

const MARK_M = '@@VNSTAT-M@@'
const MARK_D = '@@VNSTAT-D@@'

/** 解析 `readVnstat` 拿回来的三段输出。 */
export function parseVnstatOutput(raw) {
  if (typeof raw !== 'string') return null
  const iM = raw.indexOf(MARK_M)
  const iD = raw.indexOf(MARK_D)
  if (iM < 0 || iD < 0 || iD < iM) return null
  const jsonText = raw.slice(0, iM)
  const monthText = raw.slice(iM + MARK_M.length, iD)
  const dayText = raw.slice(iD + MARK_D.length)
  const parsed = parseVnstatJson(jsonText)
  if (!parsed) return null
  return {
    ...parsed,
    estimate: {
      month: parseVnstatEstimate(monthText),
      day: parseVnstatEstimate(dayText),
    },
  }
}

function safeInterface(v) {
  const s = String(v || '').trim()
  return /^[A-Za-z0-9_.:-]{1,32}$/.test(s) ? s : ''
}

/**
 * 构造远端/本机执行的 shell 脚本。
 *
 * 接口选择：配置指定 → 默认路由网卡 → vnstat 数据库第一张网卡。
 * 只用 POSIX sh + awk + sed；vnstat 未安装或没有数据时安静退出。
 */
export function buildVnstatScript(interfaceName) {
  const iface = safeInterface(interfaceName)
  return `
IFACE='${iface}'
if [ -z "$IFACE" ]; then
  IFACE=$(ip -o route show default 2>/dev/null | awk '{print $5; exit}')
fi
if [ -z "$IFACE" ]; then
  IFACE=$(LC_ALL=C vnstat --iflist 2>/dev/null | sed 's/^Available interfaces: *//' | awk '{print $1}')
fi
if [ -z "$IFACE" ]; then exit 0; fi
LC_ALL=C vnstat -i "$IFACE" --json a 2>/dev/null
printf '\\n${MARK_M}\\n'
LC_ALL=C vnstat -i "$IFACE" -m 2>/dev/null
printf '\\n${MARK_D}\\n'
LC_ALL=C vnstat -i "$IFACE" -d 2>/dev/null
exit 0
`
}

/** 执行 vnstat 采集。没有 vnstat/没数据/失败都返回 null。 */
export async function readVnstat(host, opts = {}) {
  if (!host?.exec) return null
  const script = buildVnstatScript(opts.interface)
  const out = await host.exec(['sh', '-c', script], opts.timeoutMs || 20000).catch(() => null)
  if (!out) return null
  const parsed = parseVnstatOutput(out)
  if (!parsed) return null
  if (opts.interface && safeInterface(opts.interface)
    && parsed.interface && parsed.interface !== opts.interface) {
    // 配置指定了接口但数据库返回另一个：以实际返回为准，仍可用
  }
  return parsed
}

/** 探测 vnstat 是否可用、版本、接口列表与默认路由网卡。 */
export async function probeVnstat(host) {
  const unavailable = { available: false, version: null, interfaces: [], default_interface: '' }
  if (!host?.exec) return unavailable
  const script = `
if ! command -v vnstat >/dev/null 2>&1; then
  printf 'NO\\n'
  exit 0
fi
printf 'YES\\n'
LC_ALL=C vnstat --version 2>/dev/null | head -1
LC_ALL=C vnstat --iflist 2>/dev/null | head -1
ip -o route show default 2>/dev/null | awk '{print $5; exit}'
exit 0
`
  const out = await host.exec(['sh', '-c', script], 5000).catch(() => null)
  if (!out) return unavailable
  const lines = String(out).replace(/\r/g, '').split('\n').map((l) => l.trim())
  if (lines[0] !== 'YES') return unavailable
  const versionLine = lines[1] || ''
  const vm = /vnstat\s+([0-9][0-9A-Za-z.\-]*)/i.exec(versionLine)
  const ifLine = (lines[2] || '').replace(/^Available interfaces:\s*/i, '')
  const interfaces = ifLine ? ifLine.split(/\s+/).filter(Boolean) : []
  let defaultIface = (lines[3] || '').trim()
  if (!safeInterface(defaultIface)) defaultIface = ''
  return {
    available: true,
    version: vm ? vm[1] : null,
    interfaces,
    default_interface: defaultIface,
  }
}

/** 归一化流量配置（不校验配额格式）。 */
export function normalizeTrafficConfig(input) {
  const cfg = input && typeof input === 'object' ? input : {}
  const direction = DIRECTIONS.includes(cfg.direction) ? cfg.direction : DEFAULT_TRAFFIC.direction
  const day = Number(cfg.resetDay)
  const resetDay = Number.isInteger(day) && day >= 1 && day <= 30 ? day : DEFAULT_TRAFFIC.resetDay
  const quota = typeof cfg.quota === 'string' ? cfg.quota.trim()
    : (cfg.quota === null || cfg.quota === undefined ? '' : String(cfg.quota).trim())
  return {
    quota,
    direction,
    resetDay,
    interface: safeInterface(cfg.interface),
  }
}

/** 校验用户输入的流量配置。返回 { ok, error, traffic }。 */
export function validateTrafficConfig(input) {
  if (input === undefined || input === null) return { ok: true, traffic: { ...DEFAULT_TRAFFIC } }
  if (typeof input !== 'object') return { ok: false, error: '流量配置格式不对' }
  const traffic = normalizeTrafficConfig(input)
  if (traffic.quota && parseSize(traffic.quota) === null) {
    return { ok: false, error: '流量配额格式不对，例如 2TB / 500GB / 2TiB' }
  }
  if (input.direction !== undefined && !DIRECTIONS.includes(input.direction)) {
    return { ok: false, error: '流量统计方向只能是 tx / rx / total' }
  }
  if (input.resetDay !== undefined && input.resetDay !== null && input.resetDay !== '') {
    const d = Number(input.resetDay)
    if (!Number.isInteger(d) || d < 1 || d > 30) {
      return { ok: false, error: '流量重置日必须是 1-30 之间的整数' }
    }
  }
  const rawIface = input.interface === undefined || input.interface === null ? '' : String(input.interface).trim()
  if (rawIface && !safeInterface(rawIface)) {
    return { ok: false, error: '网卡名只能包含字母、数字和 _ . : -，长度 1-32' }
  }
  return { ok: true, traffic }
}

function valueOf(entry, direction) {
  if (!entry) return null
  if (direction === 'rx') return Number(entry.rx) || 0
  if (direction === 'tx') return Number(entry.tx) || 0
  return (Number(entry.rx) || 0) + (Number(entry.tx) || 0)
}

function addMonths(y, m, delta) {
  let mm = m + delta
  let yy = y
  while (mm < 1) { mm += 12; yy -= 1 }
  while (mm > 12) { mm -= 12; yy += 1 }
  return [yy, mm]
}

function daysInMonth(y, mo) {
  return new Date(Date.UTC(y, mo, 0)).getUTCDate()
}

function cycleStartFor(dateStr, resetDay) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr || '')
  if (!m) return null
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  // 重置日超过当月天数时取月末（例如 2 月没有 30 号，重置日 30 按 28/29 算）
  const eff = Math.min(resetDay, daysInMonth(y, mo))
  if (d >= eff) return `${y}-${String(mo).padStart(2, '0')}-${String(eff).padStart(2, '0')}`
  const [py, pm] = addMonths(y, mo, -1)
  const prevEff = Math.min(resetDay, daysInMonth(py, pm))
  return `${py}-${String(pm).padStart(2, '0')}-${String(prevEff).padStart(2, '0')}`
}

/**
 * 生成记录里的精简摘要（配额、当月/当日/估算）。
 *
 * 没有数据时返回 null。配额为空时 quota_pct / quota_bytes 为 null。
 */
export function summarizeTraffic(data, config, now = Date.now()) {
  if (!data) return null
  const cfg = normalizeTrafficConfig(config)
  const direction = cfg.direction
  const resetDay = cfg.resetDay
  const months = Array.isArray(data.months) ? data.months : []
  const days = Array.isArray(data.days) ? data.days : []
  const latestMonth = months.length ? months[months.length - 1] : null
  const latestDay = days.length ? days[days.length - 1] : null
  if (!latestMonth && !latestDay) return null

  let used = null
  let monthEntry = latestMonth
  let cycleStart = null
  if (resetDay === 1) {
    if (monthEntry) {
      used = valueOf(monthEntry, direction)
      cycleStart = monthEntry.month ? `${monthEntry.month}-01` : null
    }
  } else if (latestDay) {
    cycleStart = cycleStartFor(latestDay.date, resetDay)
    if (cycleStart) {
      let rx = 0
      let tx = 0
      for (const d of days) {
        if (d.date >= cycleStart && d.date <= latestDay.date) {
          rx += Number(d.rx) || 0
          tx += Number(d.tx) || 0
        }
      }
      used = direction === 'rx' ? rx : direction === 'tx' ? tx : rx + tx
    }
  }
  if (used === null && monthEntry) used = valueOf(monthEntry, direction)

  const estRaw = data.estimate?.month || null
  const estimate = estRaw ? valueOf(estRaw, direction) : null
  const dayVal = latestDay ? valueOf(latestDay, direction) : null

  const quotaBytes = cfg.quota ? parseSize(cfg.quota) : null
  const quotaPct = quotaBytes && used !== null
    ? Math.round((used / quotaBytes) * 10000) / 100
    : null
  const estimatePct = quotaBytes && estimate !== null
    ? Math.round((estimate / quotaBytes) * 10000) / 100
    : null

  return {
    interface: data.interface || null,
    direction,
    reset_day: resetDay,
    cycle_start: cycleStart,
    updated_at_ms: data.updated_at_ms ?? null,
    updated_local: data.updated_local || null,
    created_at_ms: data.created_at_ms ?? null,
    created_local: data.created_local || null,
    month_key: monthEntry?.month || null,
    month_rx: monthEntry ? monthEntry.rx : null,
    month_tx: monthEntry ? monthEntry.tx : null,
    day_date: latestDay?.date || null,
    day_rx: latestDay ? latestDay.rx : null,
    day_tx: latestDay ? latestDay.tx : null,
    used_bytes: used,
    day_used_bytes: dayVal,
    estimate_bytes: estimate,
    estimate_day_bytes: data.estimate?.day ? valueOf(data.estimate.day, direction) : null,
    quota_bytes: quotaBytes,
    quota_pct: quotaPct,
    estimate_pct: estimatePct,
  }
}

/** 告警指标：只有配置了配额且算出了百分比时才产生。 */
export function vnstatMetrics(traffic) {
  if (!traffic) return []
  if (traffic.quota_pct === null || traffic.quota_pct === undefined) return []
  if (!Number.isFinite(Number(traffic.quota_pct))) return []
  return [[
    'traffic.quota_pct',
    Number(traffic.quota_pct),
    {
      interface: traffic.interface,
      used_bytes: traffic.used_bytes,
      quota_bytes: traffic.quota_bytes,
      estimate_bytes: traffic.estimate_bytes,
      direction: traffic.direction,
    },
  ]]
}

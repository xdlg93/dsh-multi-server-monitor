/**
 * RAID 健康采集。
 *
 * 硬件 RAID（MegaRAID）的健康状态在系统层面完全不可见：
 * /proc/mdstat 为空，lsblk 只看到一个虚拟盘。物理盘掉线、降级、重建
 * 都不会反映在容量或 IO 上，所以必须问 RAID 卡自己。
 *
 * 设计约束（给其他用户用）：
 *   - 不自动安装任何东西。没有 storcli64 就只报告「可以装」，不报错。
 *   - 没有 RAID 控制器就完全跳过，连提示都不给。
 *   - 所有失败返回 null，不影响其他指标的采集。
 */

/** 已知的 MegaRAID 控制器型号片段，用于判断要不要提示装工具。 */
const MEGARAID_HINTS = [
  'megaraid',
  'lsi logic',
  'broadcom / lsi',
  'avago',
  'perc ',
  'pike',
]

/** 找 storcli 或 MegaCli：不同厂商的发行包放在不同路径。 */
const STORCLI_CANDIDATES = [
  'storcli64',
  'storcli',
  '/opt/MegaRAID/storcli/storcli64',
  'perccli64',
  'MegaCli64',
  '/opt/MegaRAID/MegaCli/MegaCli64',
]

/**
 * 探测 RAID 能力。
 *
 * 返回 { controller, tool }：
 *   controller  检测到的控制器描述，没有则为 null
 *   tool        可用的命令行路径，没有则为 null
 *
 * 只有 controller 存在但 tool 缺失时才需要在界面上提示安装。
 */
export async function probeRaid(host) {
  const result = { controller: null, tool: null }
  if (!host) return result

  // 1. 有没有 RAID 控制器
  try {
    const lspci = await host.exec(['sh', '-c', 'lspci 2>/dev/null'], 5000)
    if (lspci) {
      for (const line of lspci.split('\n')) {
        const lower = line.toLowerCase()
        if (MEGARAID_HINTS.some((h) => lower.includes(h))) {
          // 取「:」之后的部分作为描述，例如
          // 24:00.0 RAID bus controller: Broadcom / LSI MegaRAID SAS-3 3108 [Invader] (rev 02)
          // 行形如 "24:00.0 RAID bus controller: Broadcom / LSI MegaRAID ..."，
          // 第一个冒号在 PCI 地址里，所以要取第二个冒号之后
          const parts = line.split(':')
          const desc = parts.length >= 3 ? parts.slice(2).join(':') : line
          result.controller = desc.trim().slice(0, 120)
          break
        }
      }
    }
  } catch {
    // lspci 不存在或失败，当作没有控制器
  }

  // 2. 有没有命令行工具
  for (const candidate of STORCLI_CANDIDATES) {
    const cmd = candidate.startsWith('/')
      ? `test -x ${candidate} && echo ${candidate}`
      : `command -v ${candidate}`
    const out = await host.exec(['sh', '-c', cmd], 3000)
    if (out && out.trim()) {
      result.tool = candidate.startsWith('/') ? candidate : out.trim().split('\n')[0]
      break
    }
  }

  return result
}

/** 解析 storcli `/c0 show` 里的关键行。 */
function parseController(text) {
  const out = {}
  for (const line of text.split('\n')) {
    const [rawKey, ...rest] = line.split('=')
    if (!rawKey || rest.length === 0) continue
    const key = rawKey.trim().toLowerCase()
    const value = rest.join('=').trim()
    if (key === 'product name') out.product = value
    else if (key === 'serial number') out.serial = value
    else if (key === 'controller status') out.status = value
    else if (key === 'bbu status' || key === 'battery state') out.bbu = value
    else if (key === 'temperature' || key === 'roc temperature(degree celsius)') {
      const n = Number(value.replace(/[^\d.-]/g, ''))
      if (Number.isFinite(n)) out.temp_c = n
    }
  }
  return out
}

/**
 * 解析虚拟盘列表。
 *
 * `storcli64 /c0/vall show` 的输出是按「-----」分隔的段，
 * 每段第一行是表头，第二行是数据。这里只取关键列。
 */
function parseVds(text) {
  const out = []
  for (const line of text.split('\n')) {
    // 数据行形如：0/0  0  Optimal  2861552  ...  sda
    const f = line.trim().split(/\s+/)
    if (f.length < 4) continue
    if (!/^\d+\/\d+$/.test(f[0])) continue
    const dgVd = f[0].split('/')
    out.push({
      dg: Number(dgVd[0]),
      vd: Number(dgVd[1]),
      state: f[2],
      size: f[3],
    })
  }
  return out
}

/** 解析物理盘列表，统计在线/失败数量。 */
function parsePhysical(text) {
  let total = 0
  let online = 0
  let failed = 0
  let rebuildPct = null
  for (const line of text.split('\n')) {
    const f = line.trim().split(/\s+/)
    // 只要求「EID:Slt + DID + State」三列：真实输出有十几列，
    // 但不同固件版本列数不一，按固定列数过滤会漏掉短行。
    if (f.length < 3) continue
    // 数据行形如：252:0  8  Onln  UGood  1.819 TB  SAS  sda
    if (!/^\d+:\d+$/.test(f[0])) continue
    total += 1
    const state = f[2] || ''
    if (state === 'Onln') online += 1
    if (state === 'Failed' || state === 'Offln' || state === 'Missing') failed += 1
    // 重建中会出现 Rbld 状态，进度在后面的字段里
    if (state === 'Rbld') {
      const pct = f.find((x) => /^\d+%$/.test(x))
      if (pct) rebuildPct = Number(pct.replace('%', ''))
    }
  }
  return { total, online, failed, rebuild_pct: rebuildPct }
}

/**
 * 采集一次 RAID 健康。
 *
 * 没有工具、没有控制器、命令失败，都返回 null——
 * 调用方据此判断「这一轮没有 RAID 数据」，而不是报错。
 */
export async function readRaid(host, probe) {
  if (!host || !probe?.tool) return null
  const tool = probe.tool

  const [ctrlOut, vdOut, pdOut] = await Promise.all([
    host.exec([tool, '/c0', 'show', 'all'], 8000),
    host.exec([tool, '/c0/vall', 'show'], 8000),
    host.exec([tool, '/c0/eall/sall', 'show'], 8000),
  ])
  if (!ctrlOut && !vdOut) return null

  const ctrl = ctrlOut ? parseController(ctrlOut) : {}
  const vds = vdOut ? parseVds(vdOut) : []
  const physical = pdOut ? parsePhysical(pdOut) : { total: 0, online: 0, failed: 0, rebuild_pct: null }

  return {
    controller: ctrl.product || probe.controller || 'MegaRAID',
    status: ctrl.status || null,
    bbu: ctrl.bbu || null,
    temp_c: ctrl.temp_c ?? null,
    vds,
    physical,
  }
}

/**
 * 把 RAID 状态翻译成告警指标。
 *
 * 返回 [[key, value], ...]，交给统一的阈值判定。
 * 没有 RAID 数据时返回空数组。
 */
export function raidMetrics(raid) {
  if (!raid) return []
  const out = []
  // 虚拟盘非 Optimal：降级或离线，数据有风险
  const badVd = (raid.vds || []).filter((v) => v.state && v.state !== 'Optimal')
  out.push(['raid.vd_degraded', badVd.length, { vds: badVd.map((v) => `${v.vd}:${v.state}`) }])
  // 物理盘失败数
  if (raid.physical) {
    out.push(['raid.pd_failed', raid.physical.failed || 0, {}])
    if (raid.physical.rebuild_pct !== null && raid.physical.rebuild_pct !== undefined) {
      out.push(['raid.rebuild_active', 1, { pct: raid.physical.rebuild_pct }])
    }
  }
  if (raid.temp_c !== null && raid.temp_c !== undefined) {
    out.push(['raid.temp', raid.temp_c, {}])
  }
  return out
}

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
    // 不同版本 storcli 用不同键：新版 "Product Name"，007.0813 用 "Model"
    if (key === 'product name' || (key === 'model' && !out.product)) out.product = value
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
 * 电池/超级电容状态归一化。
 *
 * 这台机器的卡没有电池，storcli 打的是 "BBU Status = NA"、"BBU = Absent"。
 * 直接把 "NA" 显示给用户没有意义，也会被当成异常染成橙色。
 * 归一成三态：ok（有且正常）、absent（没有）、problem（有但有问题）。
 */
function normalizeBbu(raw) {
  if (!raw) return { state: null, raw: null }
  const v = String(raw).toLowerCase().trim()
  if (v === 'na' || v === 'n/a' || v === 'absent' || v === 'none' || v === '') {
    return { state: 'absent', raw: String(raw) }
  }
  if (v.startsWith('opt') || v === 'ok' || v === 'good') return { state: 'ok', raw: String(raw) }
  return { state: 'problem', raw: String(raw) }
}

/**
 * 虚拟盘状态归一化。
 *
 * storcli 在表格里打的是缩写（Optl），只有单盘查询才给全称（Optimal）。
 * 直接拿缩写和 "Optimal" 比较会把健康的阵列判成降级——实测踩到过。
 */
const VD_STATE = {
  optl: 'Optimal',
  optimal: 'Optimal',
  dgrd: 'Degraded',
  degraded: 'Degraded',
  pdgd: 'Partially Degraded',
  ofln: 'Offline',
  offline: 'Offline',
  rbld: 'Rebuild',
  rec: 'Recovery',
  trans: 'Transport Ready',
  blocked: 'Blocked',
}

function normalizeVdState(raw) {
  if (!raw) return null
  return VD_STATE[String(raw).toLowerCase()] || String(raw)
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
    // DG/VD、TYPE、State 三列就够；真实输出有十几列，但固件版本不同列数不一
    if (f.length < 3) continue
    if (!/^\d+\/\d+$/.test(f[0])) continue
    const dgVd = f[0].split('/')
    // 容量在行尾（"29.104 TB"），不在固定列：
    // 行形如 "0/0 RAID5 Optl RW Yes RWTD - ON 29.104 TB"
    let size = null
    for (let i = f.length - 1; i >= 3; i -= 1) {
      if (/^(TB|GB|MB)$/i.test(f[i]) && /^[\d.]+$/.test(f[i - 1])) {
        size = `${f[i - 1]} ${f[i]}`
        break
      }
    }
    out.push({
      dg: Number(dgVd[0]),
      vd: Number(dgVd[1]),
      // 保留原始缩写供展示，同时给归一化值供判定
      state_raw: f[2],
      state: normalizeVdState(f[2]),
      size,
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
  // 记录具体是哪几块盘异常，告警文案要说清位置而不是只给个数
  const failedList = []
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
    if (state === 'Failed' || state === 'Offln' || state === 'Missing') {
      failed += 1
      failedList.push(f[0])
    }
    // 重建中会出现 Rbld 状态，进度在后面的字段里
    if (state === 'Rbld') {
      const pct = f.find((x) => /^\d+%$/.test(x))
      if (pct) rebuildPct = Number(pct.replace('%', ''))
    }
  }
  return { total, online, failed, failed_list: failedList, rebuild_pct: rebuildPct }
}

/**
 * 采集一次 RAID 健康。
 *
 * 没有工具、没有控制器、命令失败，都返回 null——
 * 调用方据此判断「这一轮没有 RAID 数据」，而不是报错。
 */
/** root 采集脚本写出的状态目录，见 scripts/dsh-raid-collect.sh。 */
export const RAID_STATE_DIR = '/run/dsh-raid'

/** 状态文件多久没更新就当作失效（秒）。定时器是 120 秒，留 5 倍余量。 */
export const RAID_STATE_MAX_AGE_MS = 10 * 60 * 1000

/**
 * 从 root 定时任务写出的状态文件读取。
 *
 * 为什么需要这条路：storcli 通过 /dev/megaraid_sas_ioctl_node 与控制器通信，
 * 该节点的 open() 要求 root——加进 disk 组只能过权限位，过不了驱动里的检查。
 * DSH 服务带 NoNewPrivileges=true，插件里调 sudo 也不行。
 * 所以由 root 定时采集写文件，插件只读。
 *
 * 返回 { raid, ageMs } 或 null。
 */
export async function readRaidStateFile(host, opts = {}) {
  if (!host?.read) return null
  const dir = opts.dir ?? RAID_STATE_DIR
  const maxAge = opts.maxAgeMs ?? RAID_STATE_MAX_AGE_MS

  const atRaw = await host.read(`${dir}/at`)
  if (!atRaw) return null
  const at = Number(atRaw.trim())
  if (!Number.isFinite(at)) return null
  const ageMs = Date.now() - at
  if (ageMs < 0 || ageMs > maxAge) return null   // 太旧或时钟异常，不用

  const [ctrlOut, vdOut, pdOut] = await Promise.all([
    host.read(`${dir}/c0`),
    host.read(`${dir}/vall`),
    host.read(`${dir}/eall`),
  ])
  if (!ctrlOut && !vdOut) return null

  const raid = buildRaid(ctrlOut, vdOut, pdOut, null)
  if (!raid) return null
  // 文件在但内容是空的（采集脚本当时读不到控制器）→ 交给直连兜底，
  // 让插件在 root 下仍有机会自己读一次。
  if (raid.vds.length === 0 && (raid.physical.total || 0) === 0) return null
  return { raid, ageMs }
}

/** 把三段原始输出组装成统一的 raid 结构。 */
function buildRaid(ctrlOut, vdOut, pdOut, fallbackName) {
  const ctrl = ctrlOut ? parseController(ctrlOut) : {}
  const vds = vdOut ? parseVds(vdOut) : []
  const physical = pdOut ? parsePhysical(pdOut) : { total: 0, online: 0, failed: 0, rebuild_pct: null }
  // 三条命令一个字都没返回 → 真的没数据
  if (!ctrlOut && !vdOut && !pdOut) return null
  return {
    controller: ctrl.product || fallbackName || 'MegaRAID',
    status: ctrl.status || null,
    bbu: ctrl.bbu || null,
    bbu_state: normalizeBbu(ctrl.bbu).state,
    temp_c: ctrl.temp_c ?? null,
    vds,
    physical,
    // 顶层冗余一份，告警归因直接取，不用层层下钻
    failed_drives: physical.failed_list || [],
  }
}

/**
 * 采集一次 RAID 健康。
 *
 * 优先读 root 定时任务写出的状态文件（普通用户可用）；
 * 没有文件时退回直接调 storcli（插件以 root 运行时可用）。
 * 两条路都失败返回 null。
 */
export async function readRaid(host, probe) {
  if (!host) return null

  // 1. 硬件 RAID：优先用 root 采集器写出的状态文件
  const fromFile = await readRaidStateFile(host).catch(() => null)
  if (fromFile) return fromFile.raid

  // 2. 硬件 RAID：插件以 root 运行时可以直接问 storcli
  let hardware = null
  if (probe?.tool) {
    const tool = probe.tool
    const [ctrlOut, vdOut, pdOut] = await Promise.all([
      host.exec([tool, '/c0', 'show', 'all'], 8000),
      host.exec([tool, '/c0/vall', 'show'], 8000),
      host.exec([tool, '/c0/eall/sall', 'show'], 8000),
    ])
    if (ctrlOut || vdOut) hardware = buildRaid(ctrlOut, vdOut, pdOut, probe.controller)
  }
  // 硬件有真实数据就用它
  if (hardware && (hardware.vds.length > 0 || (hardware.physical.total || 0) > 0)) return hardware

  // 3. 软件 RAID：/proc/mdstat 普通用户可读，不需要任何工具
  const mdadm = await readMdadm(host).catch(() => null)
  if (mdadm) return mdadm

  // 4. 都没有：返回硬件那次的空结果，让看板显示「未读到」并给出排查指引
  return hardware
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

// ---------------------------------------------------------------------------
// 软件 RAID（mdadm）
//
// /proc/mdstat 普通用户就能读，不需要 root、不需要装任何工具，
// 所以这条路径对所有用户都可用，包括没有硬件 RAID 卡的机器。
// ---------------------------------------------------------------------------

/** mdstat 里的容量单位是 1 KiB 的块。 */
const MD_BLOCK_BYTES = 1024

/** 把 mdstat 的块数换算成和 storcli 一致的显示口径（十进制 TB）。 */
function mdSize(blocks) {
  if (!Number.isFinite(blocks) || blocks <= 0) return null
  const bytes = blocks * MD_BLOCK_BYTES
  if (bytes >= 1e12) return `${(bytes / 1e12).toFixed(3)} TB`
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`
  return `${(bytes / 1e6).toFixed(0)} MB`
}

/**
 * 解析 /proc/mdstat。
 *
 * 格式（真实输出）：
 *   md0 : active raid5 sdb1[0] sdc1[1] sdd1[2]
 *         29302665856 blocks super 1.2 level 5, 512k chunk, algorithm 2 [3/3] [UUU]
 *         [====>....]  recovery = 21.5% (209862144/976630336) finish=90.2min
 *
 * 数组行给名称、状态词、级别、成员；后续行给块数、[总数/在线数] [UUU] 和进度。
 */
export function parseMdstat(text) {
  if (!text) return []
  const arrays = []
  let cur = null

  for (const raw of text.split('\n')) {
    const line = raw.replace(/\s+$/, '')
    if (!line) continue

    const head = /^(md\w+)\s*:\s*(.*)$/.exec(line)
    if (head) {
      cur = {
        name: head[1],
        state_words: [],
        level: null,
        members: [],
        total: 0,
        active: 0,
        map: null,
        size_blocks: null,
        rebuild_pct: null,
        progress_kind: null,
      }
      for (const tok of head[2].trim().split(/\s+/)) {
        if (!tok) continue
        // 级别：raid0/raid1/raid5/raid6/raid10/linear/multipath
        if (/^\[?(raid\d+|linear|multipath)\]?$/.test(tok)) {
          cur.level = tok.replace(/[[\]]/g, '')
          continue
        }
        // 成员：sdb1[0]、sdc1[1](F)
        const mem = /^([a-z]+\d*)\[(\d+)\](\([A-Z]\))?$/i.exec(tok)
        if (mem) {
          cur.members.push({ dev: mem[1], slot: Number(mem[2]), flag: mem[3] ? mem[3].slice(1, -1) : null })
          continue
        }
        if (/^\([A-Z]\)$/.test(tok)) continue
        cur.state_words.push(tok)
      }
      arrays.push(cur)
      continue
    }

    if (!cur) continue

    // 同一行里可能同时有块数和 [3/3] [UUU]，所以三条规则都试、都不提前 continue
    const blocks = /^\s*(\d+)\s+blocks/.exec(raw)
    if (blocks) cur.size_blocks = Number(blocks[1])

    const counts = /\[(\d+)\/(\d+)\]\s*\[([U_]+)\]/.exec(line)
    if (counts) {
      cur.total = Number(counts[1])
      cur.active = Number(counts[2])
      cur.map = counts[3]
    }

    const prog = /(recovery|resync|reshape|check)\s*=\s*([\d.]+)%/.exec(line)
    if (prog) {
      cur.rebuild_pct = Number(prog[2])
      cur.progress_kind = prog[1]
    }
  }

  // 成员数兜底：没有计数行时用成员列表长度
  for (const a of arrays) {
    if (!a.total) {
      a.total = a.members.length
      a.active = a.members.filter((m) => m.flag !== 'F').length
    }
  }
  return arrays
}

/** 单个数组的状态：重建中 > 降级 > 正常。 */
function mdArrayState(a) {
  if (a.rebuild_pct !== null && a.rebuild_pct !== undefined) return 'Rebuild'
  const missing = (a.map && a.map.includes('_')) || a.active < a.total
    || a.members.some((m) => m.flag === 'F')
  if (missing) return 'Degraded'
  const words = a.state_words.join(' ')
  if (/inactive/.test(words)) return 'Offline'
  return 'Optimal'
}

/**
 * 把 mdadm 数组转成和硬件 RAID 一致的结构，看板与告警共用同一套字段。
 */
export function mdadmToRaid(arrays) {
  if (!Array.isArray(arrays) || arrays.length === 0) return null
  const vds = arrays.map((a, i) => ({
    dg: null,
    vd: i,
    name: a.name,
    level: a.level,
    state_raw: [a.level, ...a.state_words].filter(Boolean).join(' '),
    state: mdArrayState(a),
    size: mdSize(a.size_blocks),
  }))
  const total = arrays.reduce((n, a) => n + (a.total || 0), 0)
  const online = arrays.reduce((n, a) => n + (a.active || 0), 0)
  const rebuilding = arrays.find((a) => a.rebuild_pct !== null && a.rebuild_pct !== undefined)
  return {
    kind: 'mdadm',
    controller: 'Linux mdadm',
    status: vds.every((v) => v.state === 'Optimal') ? 'Optimal' : 'Degraded',
    bbu: null,
    bbu_state: null,
    temp_c: null,
    vds,
    physical: {
      total,
      online,
      failed: Math.max(0, total - online),
      failed_list: arrays.flatMap((a) => a.members.filter((m) => m.flag === 'F').map((m) => `${a.name}:${m.dev}`)),
      rebuild_pct: rebuilding ? rebuilding.rebuild_pct : null,
    },
    failed_drives: arrays.flatMap((a) => a.members.filter((m) => m.flag === 'F').map((m) => `${a.name}:${m.dev}`)),
  }
}

/**
 * 读 /proc/mdstat 并转成统一结构。
 *
 * 普通用户可读，所以这条路不需要 root，也不需要任何外部工具。
 * 没有软件阵列时返回 null。
 */
export async function readMdadm(host) {
  if (!host?.read) return null
  const text = await host.read('/proc/mdstat').catch(() => null)
  if (!text) return null
  return mdadmToRaid(parseMdstat(text))
}

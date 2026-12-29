/**
 * dsh-multi-server-monitor —— 装好即自动监控所在服务器的 DSH 插件。
 *
 * 它做三件事：
 *   1. 在 Host 进程内每 60 秒采集一次指标（CPU/内存/GPU/磁盘/网络）
 *   2. 超阈值时自动归因到具体服务或容器，并通过 DSH-IM 推送
 *   3. 提供侧边栏看板与两个 Agent 工具
 *
 * 零配置启动：首次运行自动在 $DSH_HOME/dsh-multi-server-monitor/ 建目录、
 * 写默认配置。用户只需在设置里挑一个推送目标。
 */

import { readFile, writeFile, mkdir, readdir, copyFile, rm } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir, hostname } from 'node:os'
import z from '@deepseek-ai/schemastery'

import { Sampler } from './src/sampler.js'
import { LocalHost, probeLocalCapabilities } from './src/host.js'
import { localDay } from './src/day.js'
import {
  loadHosts, saveHosts, validateHost, hostDataDir, HOST_LABEL_RE,
  DEFAULT_SPOOL_DIR, SPOOL_DIR_RE, DEFAULT_SPOOL_RETENTION_DAYS,
} from './src/hosts.js'
import { readVnstat, summarizeTraffic, validateTrafficConfig, VNSTAT_TTL_MS } from './src/vnstat.js'
import { migrateLocalData } from './src/migrate.js'
import { SshHost, testSsh } from './src/ssh-host.js'
import { syncRemoteSpool } from './src/remote-spool.js'
import { buildTrend } from './src/trend.js'
import {
  computeBaseline, RULES as BASELINE_RULES, analyzeSamplingGaps,
} from './src/baseline.js'
import * as A from './src/alert.js'
import { adaptiveThresholds, describeAdaptive } from './src/adaptive.js'

export const name = 'dsh-multi-server-monitor'

export const inject = ['webServer', 'tools']

export const Config = z.object({
  dataDir: z.string().default(''),
  intervalSeconds: z.number().default(60),
  // 远程主机默认 120 秒：远端脚本要 fork 一次遍历全部进程，
  // 在 4 核机器上约占 0.4% 的持续 CPU，间隔翻倍能把这份开销减半。
  remoteIntervalSeconds: z.number().default(120),
  // 同时采集的主机数上限。SSH 连接太多会触发目标机的 MaxStartups。
  maxConcurrentHosts: z.number().default(3),
  sampleWindowSeconds: z.number().default(1),
  host: z.string().default(''),
  enableGpu: z.boolean().default(true),
  enableDocker: z.boolean().default(true),
  enablePss: z.boolean().default(false),
  alert: z.object({
    enabled: z.boolean().default(true),
    botId: z.string().default(''),
    targetId: z.string().default(''),
    format: z.string().default('plain'),
    forSamples: z.number().default(5),
    hysteresisPct: z.number().default(5),
    dailyLimit: z.number().default(0),
    cooldownMinutes: z.number().default(120),
    notifyRecovery: z.boolean().default(false),
  }),
  storage: z.object({
    metricsRetentionDays: z.number().default(14),
    incidentsRetentionDays: z.number().default(90),
    logMaxBytes: z.number().default(10 * 1024 * 1024),
    logKeep: z.number().default(5),
  }),
  // 基线期长度（小时）。默认 24；本地验证 UI 时可临时调小。
  baselineMinHours: z.number().default(24),
})

const ROUTE_PREFIX = '/api/dsh-multi-server-monitor'

/** readJson 的失败哨兵：用 Symbol 区分「解析失败」与「合法但为空的对象」。 */
const INVALID = Symbol('invalid-json')

/** 读请求体 JSON；空体返回 {}，解析失败返回 INVALID。 */
async function readJson(req, limit = 64 * 1024) {
  const chunks = []
  let size = 0
  for await (const c of req) {
    size += c.length
    if (size > limit) return INVALID
    chunks.push(c)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  try {
    return JSON.parse(text)
  } catch {
    return INVALID
  }
}
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

function shellQuoteArg(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

function json(res, status, value) {
  if (res.destroyed || res.writableEnded) return
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
  })
  res.end(body)
}

function isLoopback(req) {
  const addr = req?.socket?.remoteAddress
  return typeof addr === 'string' && LOOPBACK.has(addr)
}

/** 解析 DSH 配置里的字段（schemastery 的字段可能是 live accessor）。 */
function live(config, key, fallback) {
  const v = config?.[key]
  const raw = v !== null && typeof v === 'object' && typeof v.get === 'function' ? v.get() : v
  return raw === undefined || raw === null || raw === '' ? fallback : raw
}

export async function apply(ctx, config) {
  // ------------------------------------------------------------------
  // 路径与配置初始化
  // ------------------------------------------------------------------
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  const dataDir = live(config, 'dataDir', '') || join(dshHome, 'dsh-multi-server-monitor')
  const hostName = live(config, 'host', '') || hostname()
  const intervalSec = Math.max(10, Number(live(config, 'intervalSeconds', 60)))
  const remoteIntervalSec = Math.max(30, Number(live(config, 'remoteIntervalSeconds', 120)))
  const maxConcurrentHosts = Math.max(1, Number(live(config, 'maxConcurrentHosts', 3)))
  const baselineMinHours = Math.max(1, Number(live(config, 'baselineMinHours', 24)))
  const windowSec = Math.max(0.2, Number(live(config, 'sampleWindowSeconds', 1)))
  const remoteTimeoutMs = Math.max(5000, Number(live(config, 'remoteTimeoutSeconds', 15)) * 1000)

  await mkdir(dataDir, { recursive: true })

  // ------------------------------------------------------------------
  // 主机清单
  //
  // 本机始终存在，名字取自 host 配置或系统主机名；远程主机从 hosts.json 读。
  // 每台主机有独立的 metrics / incidents / state.json，
  // 告警状态机和每日推送额度都按主机隔离，一台主机不能吃掉另一台的额度。
  // ------------------------------------------------------------------
  let hostList = await loadHosts(dataDir, hostName)
  const localEntry = hostList.hosts.find((h) => h.kind === 'local')
  // name 是目录名，只在首次确定；label 是面板显示名，用户可随时改
  localEntry.name = localEntry.name === 'local' ? (hostName || 'local') : localEntry.name
  localEntry.label = localEntry.label || localEntry.name

  // 本地数据目录从「根目录」迁到「hosts/<名字>/」。
  // 旧版本的 metrics/incidents/state.json 直接在根目录下，迁移一次后原样可用。
  // 插件自身的安装目录：用户要跑 root 采集器时必须知道脚本在哪，
  // 给相对路径没法复制执行。
  const pluginRoot = dirname(fileURLToPath(import.meta.url))
  const raidInstallerPath = join(pluginRoot, 'scripts', 'install-raid-collector.sh')
  const cacheInstallerPath = join(pluginRoot, 'scripts', 'install-remote-cache.sh')

  /** 给新添加/编辑的 SSH 主机生成一条可复制的远端缓存安装命令。 */
  function cacheInstallCommandFor(hostName) {
    return `sudo sh ${shellQuoteArg(cacheInstallerPath)} ${shellQuoteArg(hostName)} --data-dir ${shellQuoteArg(dataDir)}`
  }

  const localDataDir = hostDataDir(dataDir, localEntry.name)
  await migrateLocalData(dataDir, localDataDir)
  await mkdir(join(localDataDir, 'metrics'), { recursive: true })
  await mkdir(join(localDataDir, 'incidents'), { recursive: true })

  // ------------------------------------------------------------------
  // 能力探测（阈值初始化需要核数与内存总量）
  // ------------------------------------------------------------------
  const localHost = new LocalHost(null)
  const cap = await probeLocalCapabilities()
  localHost.caps = cap
  localHost.name = localEntry.name
  if (!live(config, 'enableGpu', true)) cap.nvidia = false
  if (!live(config, 'enableDocker', true)) cap.docker = false

  // 阈值文件：用户可以在看板里改，也可以直接编辑。
  // 首次安装时按机器规格生成初始值，而不是用一套硬编码的通用值——
  // 384 核机器和 4 核 VPS 用同一个 CPU 阈值必然有一边不准。
  const thresholdsPath = join(dataDir, 'thresholds.json')  // 全局默认阈值
  const adaptive = adaptiveThresholds({
    ncpu: cap.ncpu,
    memTotalBytes: cap.mem_total_bytes,
    hasGpu: cap.nvidia,
  })
  let thresholds = adaptive
  let thresholdsInitialized = false
  try {
    thresholds = { ...adaptive, ...JSON.parse(await readFile(thresholdsPath, 'utf8')) }
  } catch {
    thresholdsInitialized = true
    await writeFile(thresholdsPath, JSON.stringify(adaptive, null, 2), 'utf8').catch(() => {})
  }
  const adaptiveNote = describeAdaptive({
    ncpu: cap.ncpu,
    memTotalBytes: cap.mem_total_bytes,
    hasGpu: cap.nvidia,
  })

  // 推送目标：看板里选好后写这里，优先于 cordis.patch.yml 的 config
  const settingsPath = join(dataDir, 'settings.json')
  let settings = {}
  try {
    settings = JSON.parse(await readFile(settingsPath, 'utf8'))
  } catch {
    settings = {}
  }
  async function saveSettings(next) {
    settings = { ...settings, ...next }
    await writeFile(settingsPath, JSON.stringify(settings, null, 2), 'utf8')
  }

  // ------------------------------------------------------------------
  // 基线状态机
  //
  // 窗口是「固定」的：从 startAt 起算满 baselineMinHours 小时，不随时间滚动。
  // 为什么不用滑动窗口：推荐值应该稳定，用户应用之后就不该莫名变掉；
  // 机器负载模式变了，由用户主动点「重新采集」来更新。
  // ------------------------------------------------------------------

  // 算法版本：改动基线计算逻辑时必须 +1。
  // 不 bump 的话旧缓存会原样返回，新逻辑看起来「没生效」——实测踩到过。
  //   2 → 3：样本门槛从固定 720 改成按采集间隔推导（180 秒的机器永远达不到 720）
  const BASELINE_ALGO_VERSION = 3

  const BASELINE_DEFAULT = {
    startAt: null,        // 固定窗口起点（毫秒）
    status: 'collecting', // collecting | ready | applied | dismissed
    result: null,         // 缓存的推荐结果
    appliedAt: null,
    appliedKeys: null,
    lastComputedAt: null,
  }

  /** 读基线状态；没有就按「首次采集时间」初始化。 */
  async function loadBaseline(dir = localDataDir) {
    const st = await A.loadState(dir)
    if (st.baseline && typeof st.baseline === 'object') {
      return { ...BASELINE_DEFAULT, ...st.baseline }
    }
    // 首次运行：起点取最早一条采集记录，没有就用现在
    let startAt = Date.now()
    try {
      const metricsDir = join(dir, 'metrics')
      const files = (await readdir(metricsDir)).filter((f) => f.startsWith('metrics-') && f.endsWith('.jsonl')).sort()
      if (files.length > 0) {
        const raw = await readFile(join(metricsDir, files[0]), 'utf8')
        const firstLine = raw.split('\n').find((l) => l.trim())
        if (firstLine) {
          const t = JSON.parse(firstLine).ts_ms
          if (Number.isFinite(t)) startAt = t
        }
      }
    } catch {
      // 读不到就用现在
    }
    return { ...BASELINE_DEFAULT, startAt }
  }

  /**
   * 插件停用期间定时器被销毁，采集中断，但 startAt 留在 state.json 里。
   * 重新启用后这段时间没有数据，覆盖率永远不够，基线会一直卡在 collecting。
   *
   * 这里在启动时扫一遍窗口内的实际时间戳：相邻两条记录间隔超过
   * 单次超过 3 小时、或多次累计超过 5 小时就算中断过，
   * 把 startAt 重置为现在，重新采 24 小时。
   * 只做一次，重置后写回 state.json，不会每次启动都重置。
   */
  async function resetBaselineIfInterrupted(dir = localDataDir) {
    const st = await A.loadState(dir)
    const bs = st.baseline
    if (!bs || !bs.startAt) return null
    if (bs.status === 'applied' || bs.status === 'dismissed') return null

    const times = []
    try {
      const metricsDir = join(dir, 'metrics')
      const files = (await readdir(metricsDir)).filter((f) => f.startsWith('metrics-') && f.endsWith('.jsonl')).sort()
      for (const f of files) {
        const raw = await readFile(join(metricsDir, f), 'utf8')
        for (const line of raw.split('\n')) {
          if (!line.trim()) continue
          try {
            const t = JSON.parse(line).ts_ms
            if (Number.isFinite(t) && t >= bs.startAt) times.push(t)
          } catch {
            // 坏行跳过
          }
        }
      }
    } catch {
      return null
    }
    if (times.length < 2) return null
    // 单次超过 3 小时或累计超过 5 小时都算中断
    const gaps = analyzeSamplingGaps(times)
    const action = A.baselineInterruptionAction(bs, gaps)
    if (action === 'none') return null
    const maxGap = gaps.maxGap

    // 已经出过结果的基线不能因为之后的中断而作废：
    // 推荐值是从中断前那段数据学来的，中断只说明「数据可能过时」。
    if (action === 'mark-stale') {
      const already = bs.stale
        && Math.round((bs.stale.max_gap_ms || 0) / 3600000) === Math.round(maxGap / 3600000)
      if (!already) {
        await updateBaseline((s2) => {
          s2.stale = {
            detected_at: Date.now(),
            max_gap_ms: maxGap,
            total_gap_ms: gaps.totalGap,
          }
        }, dir)
        await A.appendLog(dir,
          `${new Date().toISOString()}  BASELINE-STALE  检测到采集中断`
          + `（最长 ${Math.round(maxGap / 60000)} 分钟），保留已有推荐值并标记为可能过时`)
      }
      return gaps
    }

    // 还在采集期：中断让这段窗口不可用，从现在重新计时
    await updateBaseline((s2) => {
      s2.startAt = Date.now()
      s2.status = 'collecting'
      s2.result = null
      s2.appliedAt = null
      s2.appliedKeys = null
      s2.lastComputedAt = null
      s2.stale = null
    }, dir)
    await A.appendLog(dir,
      `${new Date().toISOString()}  BASELINE-AUTO-RESTART  检测到采集中断`
      + `（最长 ${Math.round(maxGap / 60000)} 分钟，累计 ${Math.round(gaps.totalGap / 60000)} 分钟），已重新计时`)
    return gaps
  }

  /** 修改并持久化基线状态。 */
  async function updateBaseline(mutate, dir = localDataDir) {
    const st = await A.loadState(dir)
    const bs = { ...BASELINE_DEFAULT, ...(st.baseline || {}) }
    if (!bs.startAt) {
      bs.startAt = (await loadBaseline(dir)).startAt
    }
    mutate(bs)
    st.baseline = bs
    await A.saveState(dir, st)
    return bs
  }

  /**
   * 看板读的基线视图：状态 + 缓存结果。
   * 已忽略时不再计算，省掉一次文件扫描。
   */
  async function baselineView(dir = localDataDir, hostThresholds = thresholds) {
    const bs = await loadBaseline(dir)
    if (bs.status === 'dismissed') {
      return { ...bs, result: null }
    }
    // 有缓存且算法版本一致才用缓存。
    // 加版本号是因为：改了计算逻辑后，旧缓存会让新逻辑看起来「没生效」。
    const cacheFresh = bs.result
      && bs.result.algo_version === BASELINE_ALGO_VERSION
      // 缓存里没 ready，但按时间早该 ready 了 → 视为过期，立即重算
      && (bs.result.ready || !bs.startAt || Date.now() < bs.startAt + baselineMinHours * 3600000)
    if (cacheFresh) {
      return { ...bs, result: bs.result }
    }
    if (bs.result && bs.result.algo_version === BASELINE_ALGO_VERSION) {
      // 过期缓存：重算一次再返回。
      // 必须显式传 dir 与阈值：这两个函数的默认参数是 localDataDir，
      // 漏传会让查远程主机时重算并返回本机的数据（实测踩到过：
      // 查 code 拿到的是 ps 的 startAt 与样本数）。
      await refreshBaselineCache({ force: true, dataDir: dir, thresholds: hostThresholds })
      const fresh = await loadBaseline(dir)
      return { ...fresh, result: fresh.result }
    }
    const result = await computeBaseline({
      dataDir: dir,
      startAt: bs.startAt,
      currentThresholds: hostThresholds,
      minHours: baselineMinHours,
      intervalSeconds: intervalSec,
    })
    return { ...bs, result }
  }

  /** 每小时在采集循环里跑一次，把结果缓存下来，避免每次打开看板都重算。 */
  async function refreshBaselineCache(opts = {}) {
    const dir = opts.dataDir ?? localDataDir
    const hostThresholds = opts.thresholds ?? thresholds
    const bs = await loadBaseline(dir)
    if (bs.status === 'dismissed' || bs.status === 'applied') return
    const now = Date.now()

    // 距基线期结束还有多久
    const endAt = bs.startAt ? bs.startAt + baselineMinHours * 3600000 : now
    const untilEnd = endAt - now

    // 节流窗口：
    //   - 平时每小时算一次（省资源）
    //   - 临近结束（最后 10 分钟）每 30 秒算一次
    //   - 已过期还没 ready 时每 30 秒算一次
    // 早期版本一律 1 小时节流，导致 19:49 算出 23.92 小时后要等到 20:49 才重算，
    // 用户会卡在「还需 0.1 小时」很久。
    let throttleMs = 3600000
    if (untilEnd <= 10 * 60000) throttleMs = 30000
    if (opts.force) throttleMs = 0

    if (!opts.force && bs.lastComputedAt && now - bs.lastComputedAt < throttleMs && bs.result) return

    const result = await computeBaseline({
      dataDir: dir,
      startAt: bs.startAt,
      currentThresholds: hostThresholds,
      minHours: baselineMinHours,
      intervalSeconds: intervalSec,
    })
    result.algo_version = BASELINE_ALGO_VERSION
    await updateBaseline((s2) => {
      s2.result = result
      s2.lastComputedAt = now
      // 就绪后固定为 ready，不因为后续数据变化而退回 collecting
      if (result.ready && s2.status === 'collecting') s2.status = 'ready'
    }, dir)
  }

  /**
   * 每台主机的阈值。
   *
   * 全局 thresholds.json 只是「新主机的初始值」：基线推荐出的阈值
   * 写进各自的 hosts/<name>/thresholds.json，两台机器互不覆盖。
   * 没有独立文件时继承全局值，所以老数据和新加的主机都能直接用。
   */
  const hostThresholdCache = new Map()

  function hostThresholdsPath(name) {
    return join(hostDataDir(dataDir, name), 'thresholds.json')
  }

  async function loadHostThresholds(name) {
    if (name === localEntry.name) {
      // 本机沿用根目录的 thresholds.json，保持与旧版本一致
      return thresholds
    }
    // 每次都从磁盘读：文件可能被外部编辑，缓存会让看板显示旧值。
    // 这个调用每轮采集一次，代价可忽略。
    let merged = { ...thresholds }
    try {
      const raw = JSON.parse(await readFile(hostThresholdsPath(name), 'utf8'))
      merged = { ...thresholds, ...raw }
    } catch {
      // 没有独立文件就继承全局
    }
    hostThresholdCache.set(name, merged)
    return merged
  }

  async function saveHostThresholds(name, next) {
    if (name === localEntry.name) {
      thresholds = next
      await writeFile(thresholdsPath, JSON.stringify(thresholds, null, 2), 'utf8')
      return
    }
    hostThresholdCache.set(name, next)
    await mkdir(hostDataDir(dataDir, name), { recursive: true })
    await writeFile(hostThresholdsPath(name), JSON.stringify(next, null, 2), 'utf8')
  }

  /** 当前生效的告警策略：settings.json 优先，其次 cordis.patch.yml，最后默认值。 */
  function alertPolicy() {
    const cfg = live(config, 'alert', {}) || {}
    const p = settings.policy || {}
    const pick = (k, d) => (p[k] !== undefined ? p[k] : (cfg[k] !== undefined ? cfg[k] : d))
    return {
      enabled: pick('enabled', true),
      forSamples: pick('forSamples', 5),
      hysteresisPct: pick('hysteresisPct', 5),
      cooldownMinutes: pick('cooldownMinutes', 120),
      dailyLimit: pick('dailyLimit', 0),
      notifyRecovery: pick('notifyRecovery', false),
    }
  }

  ctx.logger?.info?.(
    'dsh-multi-server-monitor: %d 核, GPU=%s, Docker=%s, 数据目录 %s',
    cap.ncpu, cap.nvidia ? 'yes' : 'no', cap.docker ? 'yes' : 'no', dataDir,
  )

  // ------------------------------------------------------------------
  // 采集循环
  // ------------------------------------------------------------------
  /**
   * 每台主机的运行时状态。
   *
   * 告警状态机、TCP 滑动窗口、每日额度都放在各自的 dataDir 里，
   * 这里只保留内存中的最新记录与失败计数，供看板和失联提示使用。
   */
  function makeRuntime(entry) {
    const isLocal = entry.kind === 'local'
    const host = isLocal ? localHost : new SshHost(entry.name, entry.ssh, { timeoutMs: remoteTimeoutMs })
    const hostCaps = isLocal ? cap : null
    return {
      entry,
      host,
      caps: hostCaps,
      dataDir: isLocal ? localDataDir : hostDataDir(dataDir, entry.name),
      intervalSec: isLocal ? intervalSec : Math.max(30, Number(entry.intervalSeconds) || remoteIntervalSec),
      sampler: hostCaps ? new Sampler(host, hostCaps) : null,
      running: false,
      lastRunAt: 0,
      lastRecord: null,
      lastError: null,
      failures: 0,
      thresholds: null,   // 每台主机自己的阈值，采集后加载
      lastDurationMs: null,
      vnstat: null,       // vnstat 采集结果（5 分钟缓存）
      vnstatAt: 0,
      trafficSummary: null,
      spoolSync: null,
      spoolGapSince: 0,
    }
  }

  /** 主机名 → 运行时。远程主机按需创建，删掉后从表里移除。 */
  const runtimes = new Map()
  function syncRuntimes() {
    const keep = new Set(hostList.hosts.map((h) => h.name))
    for (const name of [...runtimes.keys()]) {
      if (!keep.has(name)) runtimes.delete(name)
    }
    for (const entry of hostList.hosts) {
      const existing = runtimes.get(entry.name)
      if (existing && existing.host.kind === entry.kind) {
        // 同一台主机改了 SSH 参数：换掉底层连接对象，保留采集状态
        if (entry.kind === 'ssh') {
          existing.host.ssh = entry.ssh
          existing.host.timeoutMs = remoteTimeoutMs
        }
        existing.entry = entry
        // 间隔也在这里更新：改完间隔如果只改了 entry，runtime 仍按旧节奏采
        existing.intervalSec = Math.max(30, Number(entry.intervalSeconds) || (entry.kind === 'local'
          ? intervalSec
          : remoteIntervalSec))
        continue
      }
      runtimes.set(entry.name, makeRuntime(entry))
    }
  }
  syncRuntimes()

  // 每台主机都要有自己的 metrics/incidents 目录。
  // 远程主机是运行时才加进来的，如果只在启动时给本机建目录，
  // 第一次写 metrics 会因为父目录不存在而失败。
  async function ensureHostDirs() {
    for (const rt of runtimes.values()) {
      await mkdir(join(rt.dataDir, 'metrics'), { recursive: true }).catch(() => {})
      await mkdir(join(rt.dataDir, 'incidents'), { recursive: true }).catch(() => {})
    }
  }
  await ensureHostDirs()

  // 启动时恢复每台主机上一次的 latest 快照；如果是远端 spool 模式，
  // 调度器启动后会先补拉停机期间的缓存。
  for (const rt of runtimes.values()) {
    try {
      const latest = JSON.parse(await readFile(join(rt.dataDir, 'latest.json'), 'utf8'))
      if (latest && typeof latest === 'object') {
        rt.lastRecord = latest
        if (latest.capabilities && typeof latest.capabilities === 'object') rt.caps = latest.capabilities
      }
    } catch {
      // 还没有历史快照
    }
    try {
      const sync = JSON.parse(await readFile(join(rt.dataDir, 'sync-state.json'), 'utf8'))
      if (sync && typeof sync === 'object') rt.spoolSync = sync
    } catch {
      // 还没有同步状态
    }
  }

  // 停用期间采集中断过就重新计时，否则基线会永远卡在覆盖率不足。
  // 基线按主机独立，所以每台都要查一遍。
  for (const rt of runtimes.values()) {
    try {
      await resetBaselineIfInterrupted(rt.dataDir)
    } catch (e) {
      ctx.logger?.warn?.('dsh-multi-server-monitor: [%s] 基线中断检测失败 %s',
        rt.entry.name, String(e?.message || e))
    }
  }

  function runtimeOf(name) {
    // 传了主机名就必须精确匹配：查不到返回 null 让路由回 404。
    // 回退到本机是最危险的行为——主机名打错时会悄悄显示另一台的数据。
    if (!name) return runtimes.get(localEntry.name) || null
    return runtimes.get(name) || null
  }

  /**
   * 主机列表摘要：看板顶部和「主机总览」卡片用它。
   * 失联判定放在这里，而不是另做一套失联告警：
   * 连续 3 次失败就把状态标成 down，看板上一眼能看到，不额外推送打扰。
   */
  function hostSummaryList() {
    return hostList.hosts.map((entry) => {
      const rt = runtimes.get(entry.name)
      const rec = rt?.lastRecord || null
      const failures = rt?.failures || 0
      const status = !entry.enabled ? 'disabled'
        : failures >= 3 ? 'down'
          : rec ? 'ok' : 'pending'
      return {
        name: entry.name,
        label: entry.label || entry.name,
        kind: entry.kind,
        enabled: entry.enabled,
        // 连接参数要回传给看板：编辑表单靠它预填。
        // 这里只有地址、端口、用户名和私钥路径，没有密码或私钥内容。
        ssh: entry.kind === 'ssh' ? { ...entry.ssh } : null,
        status,
        failures,
        error: rt?.lastError || null,
        // 间隔可能刚被改过，runtime 里是旧值；以 hosts.json 里的配置为准。
        // 本机也允许覆盖：用户想让本机采稀一点时不必改全局配置。
        interval_seconds: Math.max(30, Number(entry.intervalSeconds) || (entry.kind === 'local'
          ? intervalSec
          : remoteIntervalSec)),
        traffic: entry.traffic || null,
        install_command: entry.kind === 'ssh' ? cacheInstallCommandFor(entry.name) : null,
        spool_dir: entry.kind === 'ssh' ? (entry.spoolDir || DEFAULT_SPOOL_DIR) : null,
        retention_days: entry.kind === 'ssh' ? (entry.retentionDays || DEFAULT_SPOOL_RETENTION_DAYS) : null,
        spool_sync: rt?.spoolSync || null,
        last_duration_ms: rt?.lastDurationMs ?? null,
        last_ok_at: rec?.ts_ms || null,
        metrics: rec ? {
          cpu_util: rec.cpu?.util ?? null,
          mem_used_pct: rec.mem?.used_pct ?? null,
          load1: rec.load?.load1 ?? null,
          // GPU 列显示最忙那张卡的利用率，与趋势图口径一致；没有 GPU 时给 null，
          // 面板显示「—」，与「0%」区分开。
          gpu_util: maxGpuUtil(rec.gpu),
          gpu_count: (rec.gpu || []).length,
          gpu_mem_pct: maxGpuMem(rec.gpu),
          // 磁盘与实时概览卡用同一口径：按块设备去重后的合计，
          // 而不是单盘最大值。两处数字不一致会让人以为哪边算错了。
          disk_used_pct: aggregateDiskPct(rec.disks),
          disk_worst_pct: maxDiskPct(rec.disks),
          ncpu: rec.ncpu,
        } : null,
      }
    })
  }

  /**
   * 取 DSH-IM 服务。
   *
   * dshIm 是 dsh-im 插件在运行时用 ctx.provide() 注册的，不是静态 Service，
   * 所以不能写进 inject 数组，只能通过 ctx.get() 可选获取。
   * 拿不到就说明 DSH-IM 没装或没启用，此时跳过推送但不影响采集。
   */
  function dshImService() {
    try {
      return ctx.get('dshIm') ?? null
    } catch {
      return null
    }
  }

  async function writeMetrics(rt, rec) {
    // 文件名用样本自身的本地日期（回放时也必须如此），
    // 读取端（baseline / trend）统一用 localDay，见 src/day.js。
    const day = localDay(new Date(rec.ts_ms || Date.now()))
    const { appendFile } = await import('node:fs/promises')
    // 目录可能在运行期被删掉（用户清理、迁移），写之前补一次，失败也只是这一轮少一条
    await mkdir(join(rt.dataDir, 'metrics'), { recursive: true }).catch(() => {})
    await appendFile(
      join(rt.dataDir, 'metrics', `metrics-${day}.jsonl`),
      `${JSON.stringify(rec)}\n`,
      'utf8',
    )
  }

  /** 最新快照缓存：DSH 启动后无需等一轮采集就能显示上次/回放后的数据。 */
  async function writeLatest(rt, rec) {
    const target = join(rt.dataDir, 'latest.json')
    const tmp = `${target}.tmp`
    try {
      await writeFile(tmp, JSON.stringify(rec), 'utf8')
      const { rename } = await import('node:fs/promises')
      await rename(tmp, target)
    } catch {
      // 看板缓存失败不影响采集与告警
    }
  }

  async function pushMessage(text, rec) {
    const alertCfg = live(config, 'alert', {}) || {}
    // 看板里保存的目标优先于 cordis.patch.yml 的 config
    const botId = settings.botId || alertCfg.botId
    const targetId = settings.targetId || alertCfg.targetId
    if (!botId || !targetId) {
      return { status: 'skipped', reason: '未配置推送目标（botId/targetId）' }
    }
    const dshIm = dshImService()
    if (!dshIm) {
      return { status: 'skipped', reason: 'DSH-IM 插件未安装或未启用' }
    }
    try {
      const result = await dshIm.send(botId, targetId, text, {
        format: alertCfg.format === 'markdown' ? 'markdown' : 'plain',
      })
      if (result?.sent === true) return { status: 'sent' }
      if (result?.queued === true) {
        return { status: 'queued', reason: result.reason || '会话过期，已入队' }
      }
      return { status: 'failed', reason: '投递未返回成功' }
    } catch (e) {
      return { status: 'failed', reason: String(e?.code || e?.message || e) }
    }
  }

  /**
   * 刷新一台主机的走量数据。
   *
   * vnstat 数据库默认每 5 分钟更新一次，按主机缓存 5 分钟；
   * 没有 vnstat 的主机不执行任何命令。失败保留上一次成功的数据。
   */
  async function refreshTraffic(rt, opts = {}) {
    const now = Date.now()
    const cfg = rt.entry.traffic || {}
    const vnCap = (rt.caps || rt.host.caps || {}).vnstat
    if (vnCap && vnCap.available === false) {
      rt.vnstat = null
      rt.trafficSummary = null
      rt.vnstatAt = now
      return null
    }
    if (!opts.force && rt.vnstat && now - rt.vnstatAt < VNSTAT_TTL_MS) {
      rt.trafficSummary = summarizeTraffic(rt.vnstat, cfg, now)
      return rt.vnstat
    }
    const data = await readVnstat(rt.host, { interface: cfg.interface }).catch(() => null)
    rt.vnstatAt = now
    if (!data) {
      rt.trafficSummary = rt.vnstat ? summarizeTraffic(rt.vnstat, cfg, now) : null
      return rt.vnstat
    }
    rt.vnstat = data
    rt.trafficSummary = summarizeTraffic(data, cfg, now)
    try {
      await mkdir(rt.dataDir, { recursive: true })
      const file = join(rt.dataDir, 'vnstat.json')
      const tmp = `${file}.tmp`
      await writeFile(tmp, JSON.stringify({ ...data, fetched_at: now }, null, 1), 'utf8')
      const { rename } = await import('node:fs/promises')
      await rename(tmp, file)
    } catch {
      // 缓存写失败不影响采集与告警
    }
    return data
  }

  /**
   * 处理一条采样记录：TCP 滑动窗口、落盘、最新快照、告警状态机与推送。
   *
   * opts.skipAlerts = true 时只写指标并推进 TCP 状态，不判定/不推送，
   * 用于回放停机期间的历史快照；opts.resetAlerts = true 时把告警状态清空，
   * 让恢复后的实时样本重新开始判定。
   */
  async function recordSample(rt, rec, opts = {}) {
    const state = await A.loadState(rt.dataDir)
    rt.thresholds = await loadHostThresholds(rt.entry.name)

    // TCP 重传率走滑动窗口，写进记录供判定与趋势图使用。
    // 必须在 writeMetrics 之前算好，否则落盘记录里这个字段永远是空的。
    const retransPct = A.rollingRetrans(state, rec.net?.tcp)
    if (rec.net?.tcp) rec.net.tcp.retrans_pct = retransPct

    await writeMetrics(rt, rec)
    await writeLatest(rt, rec)
    rt.lastRecord = rec
    if (rec.capabilities && typeof rec.capabilities === 'object') rt.caps = rec.capabilities

    if (opts.skipAlerts) {
      if (opts.resetAlerts) state.alerts = {}
      await A.saveState(rt.dataDir, state)
      return
    }

    // 策略来自 settings.json（看板可改）优先，其次 cordis.patch.yml
    const policy = alertPolicy()
    const cfg = {
      alert: {
        enabled: policy.enabled,
        for_samples: policy.forSamples,
        hysteresis_pct: policy.hysteresisPct,
        cooldown_minutes: policy.cooldownMinutes,
        daily_limit: policy.dailyLimit,
        notify_recovery: policy.notifyRecovery,
      },
      // 每台主机用各自的阈值：基线推荐按主机独立写盘，互不覆盖
      thresholds: rt.thresholds || thresholds,
    }
    const { firing, recovered } = A.evaluate(rec, cfg, state)

    for (const r of recovered) {
      await A.appendLog(rt.dataDir, `${new Date().toISOString()}  RECOVER  ${r.key} value=${r.value}`)
    }

    // 恢复通知：只有标了 notify 的项才推（RAID 换盘、重建完成），
    // 普通指标回落不打扰。全局 notify_recovery 打开时全部推。
    const notifyRecovered = recovered.filter((r) => r.notify && !r.record_only)
    if (notifyRecovered.length && (cfg.alert.enabled ?? true)) {
      const text = A.renderRecoveryMessage(notifyRecovered, rt.entry.label || rt.entry.name)
      if (text) {
        const res = await pushMessage(text, rec)
        await A.appendLog(rt.dataDir,
          `${new Date().toISOString()}  RECOVER-PUSH  ${res.status} ${res.reason || ''}`.trimEnd())
      }
    }

    if (firing.length && (cfg.alert.enabled ?? true)) {
      const attrs = {}
      const paths = {}
      const context = {
        oom: [],
        containers: rec.containers || [],
        top_procs: rec.attr?.top_procs || [],
      }
      for (const a of firing) {
        attrs[a.key] = A.attribute(rec, a.key)
        try {
          paths[a.key] = await A.writeIncident(rt.dataDir, rec, a, attrs[a.key], context)
        } catch {
          paths[a.key] = null
        }
      }

      // 记录但不推送的指标照常写事故与日志，只是不进入 DSH-IM 推送。
      const notifyAlerts = firing.filter((a) => !a.record_only)

      // 每日上限只约束真正要推送的通知；仅记录告警不占用推送额度。
      const limit = Number(cfg.alert.daily_limit ?? 0)
      const today = localDay(new Date())
      const sentToday = (state.push_log || []).filter(
        (p) => p.day === today && p.status === 'sent',
      ).length

      let pushResult
      let reason
      if (notifyAlerts.length === 0) {
        reason = '记录但不推送'
        pushResult = { status: 'skipped', reason }
      } else if (limit > 0 && sentToday >= limit) {
        reason = `已达每日上限 ${limit} 次，仅记录不推送`
        pushResult = { status: 'skipped', reason }
      } else {
        const text = A.renderMessage(notifyAlerts, attrs, rt.entry.label || rt.entry.name)
        pushResult = await pushMessage(text, rec)
        if (pushResult.status === 'sent' || pushResult.status === 'queued') {
          for (const a of notifyAlerts) {
            state.alerts[a.key].last_push = new Date().toISOString()
          }
        }
        reason = pushResult.reason || pushResult.status
      }

      state.push_log = [...(state.push_log || []), {
        at: new Date().toISOString(),
        day: today,
        status: pushResult.status,
        alerts: (notifyAlerts.length ? notifyAlerts : firing).map((a) => a.key),
        reason,
      }].slice(-500)

      const lines = [`${new Date().toISOString()}  ALERT  ${reason}`]
      for (const a of firing) {
        const at = attrs[a.key]
        lines.push(`  ${a.level.padEnd(8)} ${a.key.padEnd(28)} value=${a.value} limit=${a.limit}`
          + ` top=${at.units[0]?.name ?? '-'} share=${at.top_share_pct ?? '-'}%`
          + (a.record_only ? '  [记录但不推送]' : ''))
        if (paths[a.key]) lines.push(`           现场: ${paths[a.key]}`)
      }
      await A.appendLog(rt.dataDir, lines.join('\n'))
    }

    await A.saveState(rt.dataDir, state)
  }

  /** 每轮/每次补拉后的维护：基线缓存刷新与保留策略。 */
  async function afterSample(rt) {
    // 基线缓存：每台主机各算各的，结果写进自己的 state.json。
    // 远程主机同样要学自己的阈值，否则两台机器会共用一套推荐值。
    try {
      await refreshBaselineCache({
        dataDir: rt.dataDir,
        thresholds: rt.thresholds || await loadHostThresholds(rt.entry.name),
      })
    } catch (e) {
      ctx.logger?.warn?.('dsh-multi-server-monitor: [%s] 基线计算失败 %s',
        rt.entry.name, String(e?.message || e))
    }

    // 保留策略
    const storage = live(config, 'storage', {}) || {}
    await A.purgeMetrics(rt.dataDir, storage.metricsRetentionDays ?? 14)
    await A.purgeIncidents(rt.dataDir, storage.incidentsRetentionDays ?? 90)
    await A.rotateLog(rt.dataDir, storage.logMaxBytes ?? 10 * 1024 * 1024, storage.logKeep ?? 5)
  }

  /**
   * 自动补拉远端定时缓存：仅在监控端重启/掉线恢复后，用远端 timer 缓存的
   * 快照补齐 lastRecord 时间点之后的历史数据。缓存数据只写指标和趋势，
   * 不触发 DSH-IM 推送，并在补拉后重置告警状态，后续由实时采集重新判定。
   */
  async function syncSpoolGap(rt, sinceTs) {
    const startedAt = Date.now()
    const hostName = rt.entry.label || rt.entry.name
    let imported = 0
    const summary = await syncRemoteSpool({
      host: rt.host,
      hostName,
      dataDir: rt.dataDir,
      spoolDir: rt.entry.spoolDir || '/var/lib/dsh-monitor/spool',
      sinceTs,
      onBatch: async (records) => {
        for (const rec of records) {
          if (!(Number(rec.ts_ms) > sinceTs)) continue
          await recordSample(rt, rec, { skipAlerts: true })
          imported += 1
        }
      },
    })
    if (imported > 0) {
      const state = await A.loadState(rt.dataDir)
      state.alerts = {}
      await A.saveState(rt.dataDir, state)
      await A.appendLog(rt.dataDir,
        `${new Date().toISOString()}  SPOOL-SYNC  files=${summary.files} records=${imported} errors=${summary.errors} since=${sinceTs}`)
    }
    rt.spoolSync = summary.state
    rt.lastDurationMs = Math.max(0, Date.now() - startedAt)
    return { ...summary, imported }
  }

  async function tick(rt) {
    if (rt.running) return
    const startedAt = Date.now()
    rt.running = true
    try {
      // 远程主机每轮先取一次完整快照，采样期间的所有读取都走这份快照
      if (rt.host.kind === 'ssh') {
        // 远端脚本自带毫秒时间戳；两次快照的时间差就是真实采样窗口，
        // 不受本地与远端时钟偏差影响。这里只等一个很短的窗口：
        // SSH 往返本身已经提供了足够长的间隔，再等满 1 秒是浪费。
        const snap = await rt.host.fetch()
        if (!snap) {
          rt.failures += 1
          rt.lastError = rt.host.lastError || 'SSH 采集失败'
          await A.appendLog(rt.dataDir, `${new Date().toISOString()}  HOST-FAIL  ${rt.lastError}`)
          return
        }
        // 只有监控端曾停机/采集曾失败导致时间断层时，才自动补读远端 timer 缓存。
        // 平时远端可连接时继续使用实时 SSH 数据，不需要用户切换采集方式。
        const previousTs = Number(rt.lastRecord?.ts_ms) || 0
        const gapThresholdMs = Math.max(rt.intervalSec * 1000, 60000)
        if (!rt.spoolGapSince && previousTs > 0
          && (rt.failures > 0 || Date.now() - previousTs > gapThresholdMs)) {
          // 记住最早缺口；即使期间偶发一次实时采集成功，也不能把缺口起点往后推
          rt.spoolGapSince = previousTs
        }
        if (rt.spoolGapSince) {
          try {
            await syncSpoolGap(rt, rt.spoolGapSince)
            rt.spoolGapSince = 0
          } catch (e) {
            rt.spoolSync = { ...(rt.spoolSync || {}), last_error: String(e?.message || e) }
            await A.appendLog(rt.dataDir,
              `${new Date().toISOString()}  SPOOL-SYNC-FAIL  ${String(e?.message || e)}`).catch(() => {})
          }
        }
        if (!rt.sampler) {
          rt.caps = rt.host.caps
          rt.sampler = new Sampler(rt.host, rt.caps)
        }
        // 远程：基线与采样各是一份完整快照，两份快照的远端时间戳之差就是窗口。
        // 再叠加一个很短的本地等待，避免两份快照落到同一毫秒里。
        await rt.sampler.snapshot()
        await new Promise((r) => setTimeout(r, 300))
        // 采样前必须重新取一份快照：Sampler.sample() 的所有读取都走 host.snap，
        // 不刷新就等于拿基线那份数据和自己相减，CPU 差分恒为 0。
        const snap2 = await rt.host.fetch()
        if (!snap2) {
          rt.failures += 1
          rt.lastError = rt.host.lastError || 'SSH 采样失败'
          await A.appendLog(rt.dataDir, `${new Date().toISOString()}  HOST-FAIL  ${rt.lastError}`)
          return
        }
      } else {
        await rt.sampler.snapshot()
        await new Promise((r) => setTimeout(r, windowSec * 1000))
      }
      const rec = await rt.sampler.sample({
        host: rt.entry.label || rt.entry.name,
        // PSS 需要 root 才读得到 smaps_rollup；非 root 时只能退化成 RSS，
        // 看板会按记录里的 source 字段如实标注口径。
        pss: Boolean(rt.caps?.can_pss) && live(config, 'enablePss', false),
      })
      // 流量摘要（vnstat，5 分钟缓存）；没有 vnstat 时保持缺省，不影响其他指标
      await refreshTraffic(rt).catch(() => {})
      if (rt.trafficSummary) rec.traffic = rt.trafficSummary
      rt.lastError = null
      rt.failures = 0
      // 不要在这里写 lastRunAt：调度器已在采集开始前写过。
      // 再写一次等于把「上次采集时刻」推迟到采集结束，
      // 结果是每两拍才采一次（实测：配置 60 秒实际 120 秒，配置 180 实际 240）。
      // 这里只记录本轮耗时，供看板显示和诊断使用。
      rt.lastDurationMs = Date.now() - startedAt

      await recordSample(rt, rec)
      await afterSample(rt)
    } catch (e) {
      rt.failures += 1
      rt.lastError = String(e?.message || e)
      ctx.logger?.warn?.('dsh-multi-server-monitor: [%s] 采集失败 %s', rt.entry.name, rt.lastError)
    } finally {
      rt.running = false
    }
  }

  /**
   * 一轮调度：把到点的主机挑出来，最多并发 maxConcurrentHosts 台。
   *
   * 为什么不在定时器里直接 await：远程一台 1-3 秒，串行 5 台就吃掉大半个周期；
   * 全并发又可能触发目标机的 MaxStartups。分批并发是这两者之间的折中。
   */
  async function schedulerTick(forceNames = null) {
    const now = Date.now()
    const due = []
    const skipped = []
    for (const rt of runtimes.values()) {
      if (!rt.entry.enabled && !forceNames) continue
      if (forceNames && !forceNames.includes(rt.entry.name)) continue
      if (rt.running) { skipped.push(`${rt.entry.name}:busy`); continue }
      // 用「上次开始时刻 + 间隔」判断到点，避免上一轮慢的时候把下一轮堆起来
      if (!forceNames && rt.lastRunAt && now - rt.lastRunAt < rt.intervalSec * 1000 - 1000) {
        skipped.push(`${rt.entry.name}:${Math.round((now - rt.lastRunAt) / 1000)}s/${rt.intervalSec}s`)
        continue
      }
      due.push(rt)
    }
    // 只在有主机被跳过时记一条，避免正常情况刷屏。
    // 实测踩到过：配置 60 秒，实际每 120 秒才采一次，原因就是每拍都判定「未到点」，
    // 这条日志能直接看出跳过的原因和已过时间。
    if (skipped.length > 0 && !forceNames) {
      ctx.logger?.debug?.('dsh-multi-server-monitor: 调度跳过 %s（拍子 %ds）',
        skipped.join(', '), beatSec)
    }
    for (let i = 0; i < due.length; i += maxConcurrentHosts) {
      const batch = due.slice(i, i + maxConcurrentHosts)
      for (const rt of batch) rt.lastRunAt = now
      await Promise.all(batch.map((rt) => tick(rt)))
    }
  }

  // 主循环用最短的那个间隔打拍子，每拍只采到点的主机。
  // 这样本机 60 秒、远程 120 秒可以并存，不需要为每台主机各开一个定时器。
  const beatSec = Math.min(intervalSec, ...hostList.hosts.filter((h) => h.kind === 'ssh')
    .map((h) => Math.max(30, Number(h.intervalSeconds) || remoteIntervalSec)), intervalSec)

  // 拍子实际间隔：实测配置 60 秒却每 120 秒采一次，怀疑定时器周期不是请求值。
  // 这里记录每拍的真实时刻，日志里一看就知道。
  let lastBeatAt = 0
  let beatCount = 0

  ctx.effect(() => {
    ctx.logger?.info?.('dsh-multi-server-monitor: 调度器启动 拍子=%ds 主机=%s',
      beatSec, hostList.hosts.map((h) => `${h.name}:${h.kind === 'local' ? intervalSec : (h.intervalSeconds || remoteIntervalSec)}s`).join(', '))
    const timer = setInterval(() => {
      const now = Date.now()
      const since = lastBeatAt ? now - lastBeatAt : null
      lastBeatAt = now
      beatCount += 1
      // 前 10 拍每拍都记，之后每 10 拍记一次，避免刷屏
      if (beatCount <= 10 || beatCount % 10 === 0) {
        ctx.logger?.info?.('dsh-multi-server-monitor: 拍子 #%d 实际间隔=%s 期望=%ds',
          beatCount, since === null ? '首次' : `${Math.round(since / 100) / 10}s`, beatSec)
      }
      schedulerTick().catch(() => {})
    }, beatSec * 1000)
    // 启动后 1.5 秒先采一次；同时把 lastRunAt 记为此刻，
    // 否则第一拍会认为「从未采过」再采一次，造成一次 60 秒的异常间隔。
    setTimeout(() => {
      // 启动后 1.5 秒先采一次。lastRunAt 记为「此刻 - 各自主机的间隔」，
      // 这样第一拍（t=60）对每台主机都正好到点：
      //   - 若记成此刻，60 秒的主机要等到第二拍才采（首采与第二采间隔 118 秒）
      //   - 若记成 0，第一拍会重复采一次（间隔 58.5 秒）
      const now = Date.now()
      for (const rt of runtimes.values()) rt.lastRunAt = now - rt.intervalSec * 1000
      schedulerTick().catch(() => {})
    }, 1500)
    return () => clearInterval(timer)
  }, 'dsh-multi-server-monitor: collect loop')

  // ------------------------------------------------------------------
  // API 路由
  // ------------------------------------------------------------------
  const routes = [
    {
      path: `${ROUTE_PREFIX}/summary`,
      async handler(req, res) {
        if (!isLoopback(req)) return json(res, 403, { error: 'loopback-only' })
        const url = new URL(req.url || '/', 'http://dsh.invalid')
        const rt = runtimeOf(url.searchParams.get('host') || '')
        if (!rt) return json(res, 404, { error: 'unknown-host' })
        const state = await A.loadState(rt.dataDir)
        return json(res, 200, {
          ok: Boolean(rt.lastRecord),
          record: rt.lastRecord,
          error: rt.lastError,
          capabilities: {
            ...(rt.caps || rt.host.caps || {}),
            // RAID 采集器路径：看板据此显示可直接复制的 sudo 命令
            raid_installer: raidInstallerPath,
          },
          // 每台主机返回自己的阈值，看板据此显示与编辑
          thresholds: await loadHostThresholds(rt.entry.name),
          thresholds_initialized: thresholdsInitialized,
          adaptive_note: adaptiveNote,
          // host 必须是内部名：前端拿它去请求 /trend、/baseline、/thresholds，
          // 这些路由用 runtimes.get(name) 查表，key 是目录名而不是显示名。
          // 显示名单独给 host_label，界面展示用它。
          host: rt.entry.name,
          host_label: rt.entry.label || rt.entry.name,
          host_kind: rt.entry.kind,
          traffic_config: rt.entry.traffic || null,
          spool_sync: rt.spoolSync || null,
          hosts: hostSummaryList(),
          interval_seconds: rt.intervalSec,
          alert: {
            botId: settings.botId || (live(config, 'alert', {}) || {}).botId || '',
            targetId: settings.targetId || (live(config, 'alert', {}) || {}).targetId || '',
            enabled: (live(config, 'alert', {}) || {}).enabled !== false,
            // 告警策略：看板可编辑，存进 settings.json 覆盖 cordis.patch.yml
            policy: alertPolicy(),
          },
          push_log: (state.push_log || []).slice(-20),
        })
      },
    },
    {
      /**
       * 流量明细（vnstat）。
       * 返回缓存里的按月/按天/5 分钟数据与配额摘要；不在这里执行 SSH。
       */
      path: `${ROUTE_PREFIX}/traffic`,
      async handler(req, res) {
        if (!isLoopback(req)) return json(res, 403, { error: 'loopback-only' })
        const url = new URL(req.url || '/', 'http://dsh.invalid')
        const rt = runtimeOf(url.searchParams.get('host') || '')
        if (!rt) return json(res, 404, { error: 'unknown-host' })
        let data = rt.vnstat
        if (!data) {
          try {
            const raw = await readFile(join(rt.dataDir, 'vnstat.json'), 'utf8')
            const parsed = JSON.parse(raw)
            if (parsed && typeof parsed === 'object') data = parsed
          } catch {
            // 还没采集到缓存
          }
        }
        const vnCap = (rt.caps || rt.host.caps || {}).vnstat || null
        return json(res, 200, {
          host: rt.entry.name,
          available: Boolean(vnCap?.available),
          version: vnCap?.version || null,
          traffic_config: rt.entry.traffic || null,
          summary: summarizeTraffic(data, rt.entry.traffic || {}),
          detail: data || null,
        })
      },
    },
    {
      path: `${ROUTE_PREFIX}/refresh`,
      async handler(req, res) {
        if (!isLoopback(req)) return json(res, 403, { error: 'loopback-only' })
        if (req.method !== 'POST') return json(res, 405, { error: 'method-not-allowed' })
        try {
          const url = new URL(req.url || '/', 'http://dsh.invalid')
          const which = url.searchParams.get('host')
          const targets = which ? [which] : [...runtimes.keys()]
          const rt = runtimeOf(which || '')
          const before = rt?.lastRecord?.ts_ms ?? 0
          // 立即跑一次完整采集（快照 + 窗口 + 差分 + 告警判定），
          // 而不是只把内存里的最新记录再返回一遍。
          await schedulerTick(targets)
          // 刷新后重算基线：指定主机就只算那一台，不指定就把所有主机各算一遍
          for (const name of (which ? [which] : [...runtimes.keys()])) {
            const target = runtimes.get(name)
            if (!target) continue
            await refreshBaselineCache({
              force: true,
              dataDir: target.dataDir,
              thresholds: await loadHostThresholds(target.entry.name),
            }).catch(() => {})
          }
          const after = runtimeOf(which || '')
          return json(res, 200, {
            ok: Boolean(after?.lastRecord),
            refreshed: (after?.lastRecord?.ts_ms ?? 0) > before,
            record: after?.lastRecord ?? null,
            error: after?.lastError ?? null,
          })
        } catch (e) {
          return json(res, 500, { error: String(e?.message || e) })
        }
      },
    },
    {
      path: `${ROUTE_PREFIX}/incidents`,
      async handler(req, res) {
        if (!isLoopback(req)) return json(res, 403, { error: 'loopback-only' })
        const url = new URL(req.url || '/', 'http://dsh.invalid')
        const rt = runtimeOf(url.searchParams.get('host') || '')
        if (!rt) return json(res, 404, { error: 'unknown-host' })
        const items = await listIncidents(rt.dataDir, 30)
        return json(res, 200, { count: items.length, incidents: items })
      },
    },
    {
      path: `${ROUTE_PREFIX}/trend`,
      async handler(req, res) {
        if (!isLoopback(req)) return json(res, 403, { error: 'loopback-only' })
        const url = new URL(req.url || '/', 'http://dsh.invalid')
        const range = url.searchParams.get('range') || '24h'
        const raw = url.searchParams.get('metrics')
        const metrics = raw ? raw.split(',').map((s) => s.trim()).filter(Boolean) : undefined
        try {
          const rt = runtimeOf(url.searchParams.get('host') || '')
          if (!rt) return json(res, 404, { error: 'unknown-host' })
          const trend = await buildTrend({ dataDir: rt.dataDir, range, metrics, thresholds })
          return json(res, 200, trend)
        } catch (e) {
          return json(res, 500, { error: String(e?.message || e) })
        }
      },
    },
    {
      path: `${ROUTE_PREFIX}/thresholds`,
      async handler(req, res) {
        if (!isLoopback(req)) return json(res, 403, { error: 'loopback-only' })
        const url0 = new URL(req.url || '/', 'http://dsh.invalid')
        const rt0 = runtimeOf(url0.searchParams.get('host') || '')
        if (!rt0) return json(res, 404, { error: 'unknown-host' })
        const hostTh = await loadHostThresholds(rt0.entry.name)
        if (req.method === 'GET') return json(res, 200, { thresholds: hostTh, host: rt0.entry.name })
        if (req.method !== 'POST') return json(res, 405, { error: 'method-not-allowed' })

        let payload
        try {
          const chunks = []
          for await (const c of req) chunks.push(c)
          payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {
          return json(res, 400, { error: 'invalid-json' })
        }
        const updates = payload?.thresholds
        if (!updates || typeof updates !== 'object') {
          return json(res, 400, { error: 'thresholds is required' })
        }
        const next = { ...hostTh }
        for (const [k, v] of Object.entries(updates)) {
          if (!(k in A.DEFAULT_THRESHOLDS)) continue
          const warn = v?.warn === '' || v?.warn === null ? null : Number(v?.warn)
          const crit = v?.crit === '' || v?.crit === null ? null : Number(v?.crit)
          if (warn !== null && !Number.isFinite(warn)) continue
          if (crit !== null && !Number.isFinite(crit)) continue
          if (warn !== null && crit !== null && warn > crit) {
            return json(res, 422, { error: `warn 不能大于 crit（${k}）` })
          }
          // 保留阈值项上的其他字段（for_samples、hysteresis_pct、notify_recovery、
          // record_only），否则保存一次阈值就会把 RAID 特殊策略和静音设置抹掉。
          const entry = { ...(hostTh[k] || {}), warn, crit }
          if (v && Object.prototype.hasOwnProperty.call(v, 'record_only')) {
            entry.record_only = Boolean(v.record_only)
          }
          next[k] = entry
        }
        await saveHostThresholds(rt0.entry.name, next)
        return json(res, 200, { saved: Object.keys(updates), thresholds: next, host: rt0.entry.name })
      },
    },
    {
      path: `${ROUTE_PREFIX}/baseline`,
      async handler(req, res) {
        if (!isLoopback(req)) return json(res, 403, { error: 'loopback-only' })
        try {
          const url = new URL(req.url || '/', 'http://dsh.invalid')
          const rt = runtimeOf(url.searchParams.get('host') || '')
          if (!rt) return json(res, 404, { error: 'unknown-host' })
          const th = await loadHostThresholds(rt.entry.name)
          const view = await baselineView(rt.dataDir, th)
          return json(res, 200, { ...view, host: rt.entry.name })
        } catch (e) {
          return json(res, 500, { error: String(e?.message || e) })
        }
      },
    },
    {
      path: `${ROUTE_PREFIX}/baseline/apply`,
      async handler(req, res) {
        if (!isLoopback(req)) return json(res, 403, { error: 'loopback-only' })
        if (req.method !== 'POST') return json(res, 405, { error: 'method-not-allowed' })
        const payload = await readJson(req)
        if (payload === INVALID) return json(res, 400, { error: 'invalid-json' })
        try {
          const url = new URL(req.url || '/', 'http://dsh.invalid')
          const rt = runtimeOf(url.searchParams.get('host') || '')
          if (!rt) return json(res, 404, { error: 'unknown-host' })
          const th = await loadHostThresholds(rt.entry.name)
          const b = await baselineView(rt.dataDir, th)
          if (!b.result || !b.result.ready) {
            return json(res, 409, { error: b.result?.reason || '基线尚未就绪', ready: false })
          }
          const only = Array.isArray(payload?.keys) && payload.keys.length
            ? new Set(payload.keys)
            : null
          const next = { ...th }
          const applied = []
          for (const [key, rec] of Object.entries(b.result.recommendations)) {
            if (only && !only.has(key)) continue
            next[key] = { ...(next[key] || {}), warn: rec.warn, crit: rec.crit }
            applied.push(key)
          }
          if (applied.length === 0) {
            return json(res, 400, { error: '没有可应用的推荐项' })
          }
          // 写进该主机自己的阈值文件，不覆盖其他主机
          await saveHostThresholds(rt.entry.name, next)
          await updateBaseline((bs) => {
            // 方案 A：单项应用不改变状态，用户可以从推荐表继续应用其他项。
            // 只有把全部推荐项都应用完，才把状态转为 applied。
            const prev = Array.isArray(bs.appliedKeys) ? bs.appliedKeys : []
            const merged = [...new Set([...prev, ...applied])]
            bs.appliedKeys = merged
            const total = Object.keys(b.result.recommendations).length
            if (merged.length >= total) {
              bs.status = 'applied'
              bs.appliedAt = Date.now()
            }
            // 阈值变了，缓存的推荐结果里 changed / current 已过期，
            // 清掉让下次查询按新阈值重算。
            bs.result = null
            bs.lastComputedAt = null
          }, rt.dataDir)
          await A.appendLog(rt.dataDir, `${new Date().toISOString()}  BASELINE-APPLY  ${applied.length} 项`)
          return json(res, 200, {
            applied,
            thresholds: next,
            baseline: await baselineView(rt.dataDir, next),
            host: rt.entry.name,
          })
        } catch (e) {
          return json(res, 500, { error: String(e?.message || e) })
        }
      },
    },
    {
      path: `${ROUTE_PREFIX}/baseline/restart`,
      async handler(req, res) {
        if (!isLoopback(req)) return json(res, 403, { error: 'loopback-only' })
        if (req.method !== 'POST') return json(res, 405, { error: 'method-not-allowed' })
        try {
          const url = new URL(req.url || '/', 'http://dsh.invalid')
          const rt = runtimeOf(url.searchParams.get('host') || '')
          if (!rt) return json(res, 404, { error: 'unknown-host' })
          // 以「现在」为新起点重新采 24 小时；旧结果作废。
          // 只动这一台主机：每台主机有自己的 state.json。
          await updateBaseline((bs) => {
            bs.startAt = Date.now()
            bs.status = 'collecting'
            bs.result = null
            bs.appliedAt = null
            bs.appliedKeys = null
            bs.lastComputedAt = null
            // 用户主动重新采集，过时标记不再适用
            bs.stale = null
          }, rt.dataDir)
          await A.appendLog(rt.dataDir, `${new Date().toISOString()}  BASELINE-RESTART`)
          const th = await loadHostThresholds(rt.entry.name)
          return json(res, 200, { baseline: await baselineView(rt.dataDir, th), host: rt.entry.name })
        } catch (e) {
          return json(res, 500, { error: String(e?.message || e) })
        }
      },
    },
    {
      path: `${ROUTE_PREFIX}/baseline/dismiss`,
      async handler(req, res) {
        if (!isLoopback(req)) return json(res, 403, { error: 'loopback-only' })
        if (req.method !== 'POST') return json(res, 405, { error: 'method-not-allowed' })
        try {
          const url = new URL(req.url || '/', 'http://dsh.invalid')
          const rt = runtimeOf(url.searchParams.get('host') || '')
          if (!rt) return json(res, 404, { error: 'unknown-host' })
          await updateBaseline((bs) => { bs.status = 'dismissed' }, rt.dataDir)
          await A.appendLog(rt.dataDir, `${new Date().toISOString()}  BASELINE-DISMISS`)
          const th = await loadHostThresholds(rt.entry.name)
          return json(res, 200, { baseline: await baselineView(rt.dataDir, th), host: rt.entry.name })
        } catch (e) {
          return json(res, 500, { error: String(e?.message || e) })
        }
      },
    },
    {
      // 主机列表：看板顶部切换器和「主机总览」卡片的数据源
      path: `${ROUTE_PREFIX}/hosts`,
      async handler(req, res) {
        if (!isLoopback(req)) return json(res, 403, { error: 'loopback-only' })
        return json(res, 200, { hosts: hostSummaryList(), local: localEntry.name })
      },
    },
    {
      // 添加主机：先测试连接，成功才落盘，避免存一条永远连不上的配置
      path: `${ROUTE_PREFIX}/hosts/add`,
      async handler(req, res) {
        if (!isLoopback(req)) return json(res, 403, { error: 'loopback-only' })
        if (req.method !== 'POST') return json(res, 405, { error: 'method-not-allowed' })
        const payload = await readJson(req)
        if (payload === INVALID) return json(res, 400, { error: 'invalid-json' })

        const existing = hostList.hosts.map((h) => h.name)
        const checked = validateHost(payload, existing)
        if (!checked.ok) return json(res, 422, { error: checked.error })

        const test = await testSsh(checked.host.name, checked.host.ssh, remoteTimeoutMs)
        if (!test.ok) {
          return json(res, 502, {
            error: `连接失败：${test.detail}`,
            hint: '确认目标机已开启 SSH，并已配置免密登录（ssh-copy-id），私钥路径正确',
          })
        }
        hostList.hosts.push(checked.host)
        await saveHosts(dataDir, hostList.hosts)
        syncRuntimes()
        await ensureHostDirs()
        await A.appendLog(localDataDir, `${new Date().toISOString()}  HOST-ADD  ${checked.host.name} ${checked.host.ssh.host}`)
        // 立即采一次，让看板马上有数
        await schedulerTick([checked.host.name]).catch(() => {})
        return json(res, 200, {
          added: checked.host.name,
          detail: test.detail,
          hosts: hostSummaryList(),
          install_command: cacheInstallCommandFor(checked.host.name),
        })
      },
    },
    {
      // 测试连接：不落盘，只验证能否连上并读到 /proc
      path: `${ROUTE_PREFIX}/hosts/test`,
      async handler(req, res) {
        if (!isLoopback(req)) return json(res, 403, { error: 'loopback-only' })
        if (req.method !== 'POST') return json(res, 405, { error: 'method-not-allowed' })
        const payload = await readJson(req)
        if (payload === INVALID) return json(res, 400, { error: 'invalid-json' })
        const ssh = {
          host: String(payload?.ssh?.host || '').trim(),
          port: Number(payload?.ssh?.port) || 22,
          user: String(payload?.ssh?.user || '').trim(),
          keyPath: String(payload?.ssh?.keyPath || '').trim(),
        }
        if (!ssh.host || !/^[A-Za-z0-9._:-]+$/.test(ssh.host)) {
          return json(res, 422, { error: '地址格式不对' })
        }
        const test = await testSsh(String(payload?.name || 'test'), ssh, remoteTimeoutMs)
        return json(res, test.ok ? 200 : 502, test)
      },
    },
    {
      /**
       * 编辑主机。
       *
       * name 是目录名，首次添加后不再变；label 是面板显示名，可以随时改。
       * 连接参数（地址/端口/用户/私钥/间隔）改了先测一次连接，通过才保存。
       */
      path: `${ROUTE_PREFIX}/hosts/update`,
      async handler(req, res) {
        if (!isLoopback(req)) return json(res, 403, { error: 'loopback-only' })
        if (req.method !== 'POST') return json(res, 405, { error: 'method-not-allowed' })
        const payload = await readJson(req)
        if (payload === INVALID) return json(res, 400, { error: 'invalid-json' })

        const name = String(payload?.name || '')
        const entry = hostList.hosts.find((h) => h.name === name)
        if (!entry) return json(res, 404, { error: '主机不存在' })

        // 显示名：两种主机都能改，只影响面板，不动目录
        if (payload?.label !== undefined) {
          const label = String(payload.label || '').trim()
          if (!HOST_LABEL_RE.test(label)) {
            return json(res, 422, { error: '显示名不能含斜杠或换行，长度 1-32' })
          }
          entry.label = label
        }

        if (payload?.enabled !== undefined) entry.enabled = Boolean(payload.enabled)

        if (payload?.traffic !== undefined) {
          const checked = validateTrafficConfig(payload.traffic)
          if (!checked.ok) return json(res, 422, { error: checked.error })
          entry.traffic = checked.traffic
        }

        if (entry.kind === 'ssh' && payload?.spoolDir !== undefined) {
          const dir = String(payload.spoolDir || '').trim() || DEFAULT_SPOOL_DIR
          if (!SPOOL_DIR_RE.test(dir)) {
            return json(res, 422, { error: '远端缓存目录格式不对，只接受绝对路径或 ~/ 开头路径' })
          }
          entry.spoolDir = dir
        }
        if (entry.kind === 'ssh' && payload?.retentionDays !== undefined) {
          const days = Number(payload.retentionDays)
          if (!Number.isInteger(days) || days < 1 || days > 365) {
            return json(res, 422, { error: '远端缓存保留天数必须在 1-365 之间' })
          }
          entry.retentionDays = days
        }

        if (payload?.intervalSeconds !== undefined) {
          const iv = payload.intervalSeconds === null || payload.intervalSeconds === ''
            ? null
            : Number(payload.intervalSeconds)
          if (iv !== null && (!Number.isFinite(iv) || iv < 30 || iv > 3600)) {
            return json(res, 422, { error: '采集间隔必须在 30-3600 秒之间' })
          }
          entry.intervalSeconds = iv
        }

        // 连接参数只有 SSH 主机能改；改了必须先连得上
        if (entry.kind === 'ssh' && payload?.ssh && typeof payload.ssh === 'object') {
          const host = String(payload.ssh.host || '').trim()
          if (!host || !/^[A-Za-z0-9._:-]+$/.test(host)) {
            return json(res, 422, { error: '地址格式不对，只接受域名或 IP' })
          }
          const port = payload.ssh.port === undefined || payload.ssh.port === ''
            ? 22
            : Number(payload.ssh.port)
          if (!Number.isInteger(port) || port < 1 || port > 65535) {
            return json(res, 422, { error: '端口必须在 1-65535 之间' })
          }
          const user = String(payload.ssh.user || '').trim()
          if (user && !/^[A-Za-z0-9._-]+$/.test(user)) {
            return json(res, 422, { error: '用户名含非法字符' })
          }
          const keyPath = String(payload.ssh.keyPath || '').trim()
          if (/[\n\r\0]/.test(keyPath)) {
            return json(res, 422, { error: '私钥路径含非法字符' })
          }
          const next = { host, port, user, keyPath }
          const changed = next.host !== entry.ssh.host || next.port !== entry.ssh.port
            || next.user !== entry.ssh.user || next.keyPath !== entry.ssh.keyPath
          if (changed) {
            const test = await testSsh(entry.name, next, remoteTimeoutMs)
            if (!test.ok) {
              return json(res, 502, {
                error: `连接失败：${test.detail}`,
                hint: '改完连接参数必须先能连上，否则会每轮采集都失败',
              })
            }
            entry.ssh = next
          }
        }

        await saveHosts(dataDir, hostList.hosts)
        syncRuntimes()
        await A.appendLog(localDataDir, `${new Date().toISOString()}  HOST-UPDATE  ${name} label=${entry.label}`)
        return json(res, 200, {
          updated: name,
          hosts: hostSummaryList(),
          ...(entry.kind === 'ssh' ? { install_command: cacheInstallCommandFor(entry.name) } : {}),
        })
      },
    },
    {
      // 删除主机：连同它的历史数据一起删，避免留下孤儿目录
      path: `${ROUTE_PREFIX}/hosts/remove`,
      async handler(req, res) {
        if (!isLoopback(req)) return json(res, 403, { error: 'loopback-only' })
        if (req.method !== 'POST') return json(res, 405, { error: 'method-not-allowed' })
        const payload = await readJson(req)
        if (payload === INVALID) return json(res, 400, { error: 'invalid-json' })
        const name = String(payload?.name || '')
        const entry = hostList.hosts.find((h) => h.name === name)
        if (!entry) return json(res, 404, { error: '主机不存在' })
        if (entry.kind === 'local') return json(res, 422, { error: '本机不能删除' })

        hostList.hosts = hostList.hosts.filter((h) => h.name !== name)
        await saveHosts(dataDir, hostList.hosts)
        syncRuntimes()
        // 目录名来自主机名，已通过 validateHost 的白名单校验，这里再确认一次前缀
        const dir = hostDataDir(dataDir, name)
        if (dir.startsWith(join(dataDir, 'hosts') + '/')) {
          await rm(dir, { recursive: true, force: true }).catch(() => {})
        }
        await A.appendLog(localDataDir, `${new Date().toISOString()}  HOST-REMOVE  ${name}`)
        return json(res, 200, { removed: name, hosts: hostSummaryList() })
      },
    },
    {
      // 启停某台主机（暂停采集但保留数据）
      path: `${ROUTE_PREFIX}/hosts/toggle`,
      async handler(req, res) {
        if (!isLoopback(req)) return json(res, 403, { error: 'loopback-only' })
        if (req.method !== 'POST') return json(res, 405, { error: 'method-not-allowed' })
        const payload = await readJson(req)
        if (payload === INVALID) return json(res, 400, { error: 'invalid-json' })
        const entry = hostList.hosts.find((h) => h.name === String(payload?.name || ''))
        if (!entry) return json(res, 404, { error: '主机不存在' })
        entry.enabled = payload?.enabled === undefined ? !entry.enabled : Boolean(payload.enabled)
        await saveHosts(dataDir, hostList.hosts)
        syncRuntimes()
        return json(res, 200, { hosts: hostSummaryList() })
      },
    },
    {
      path: `${ROUTE_PREFIX}/targets`,
      async handler(req, res) {
        if (!isLoopback(req)) return json(res, 403, { error: 'loopback-only' })
        const dshIm = dshImService()
        const current = {
          botId: settings.botId || (live(config, 'alert', {}) || {}).botId || '',
          targetId: settings.targetId || (live(config, 'alert', {}) || {}).targetId || '',
        }
        if (!dshIm) return json(res, 200, { available: false, targets: [], current })
        try {
          const bots = await dshIm.listBots()
          const targets = []
          for (const b of bots) {
            let listed
            try {
              listed = await dshIm.listTargets(b.botId)
            } catch (e) {
              return json(res, 200, {
                available: true, targets: [], current,
                error: `listTargets(${b.botId}) 失败: ${String(e?.message || e)}`,
              })
            }
            // ctx.provide 暴露的 listTargets 已经解包成数组；
            // 直接调 deliveryService 时才是 { botId, channel, targets }。两种都兼容。
            const arr = Array.isArray(listed) ? listed : (listed?.targets || [])
            for (const t of arr) {
              targets.push({
                botId: b.botId,
                channel: b.channel,
                targetId: t.targetId,
                name: t.name ?? null,
                kind: t.kind ?? null,
              })
            }
          }
          return json(res, 200, {
            available: true,
            targets,
            current,
            // 便于诊断：把机器人列表也返回，看是 listBots 空还是 listTargets 空
            bots: (bots || []).map((b) => ({ botId: b.botId, channel: b.channel })),
          })
        } catch (e) {
          return json(res, 200, { available: false, targets: [], current, error: String(e?.message || e) })
        }
      },
    },
    {
      path: `${ROUTE_PREFIX}/config`,
      async handler(req, res) {
        if (!isLoopback(req)) return json(res, 403, { error: 'loopback-only' })
        if (req.method !== 'POST') return json(res, 405, { error: 'method-not-allowed' })
        let payload
        try {
          const chunks = []
          for await (const c of req) chunks.push(c)
          payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {
          return json(res, 400, { error: 'invalid-json' })
        }
        // 推送目标
        if (payload?.botId !== undefined || payload?.targetId !== undefined) {
          const botId = typeof payload?.botId === 'string' ? payload.botId.trim() : ''
          const targetId = typeof payload?.targetId === 'string' ? payload.targetId.trim() : ''
          if (!botId || !targetId) {
            return json(res, 400, { error: 'botId 和 targetId 都必须填写' })
          }
          await saveSettings({ botId, targetId })
          return json(res, 200, { saved: { botId, targetId }, policy: alertPolicy() })
        }

        // 告警策略
        const raw = payload?.policy
        if (!raw || typeof raw !== 'object') {
          return json(res, 400, { error: '需要 botId/targetId 或 policy' })
        }
        const num = (v, lo, hi, d) => {
          const n = Number(v)
          if (!Number.isFinite(n)) return d
          return Math.min(hi, Math.max(lo, Math.round(n * 100) / 100))
        }
        const policy = {
          enabled: raw.enabled === undefined ? alertPolicy().enabled : Boolean(raw.enabled),
          forSamples: num(raw.forSamples, 1, 1440, 5),
          hysteresisPct: num(raw.hysteresisPct, 0, 50, 5),
          cooldownMinutes: num(raw.cooldownMinutes, 0, 10080, 120),
          dailyLimit: num(raw.dailyLimit, 0, 1000, 0),
          notifyRecovery: Boolean(raw.notifyRecovery),
        }
        await saveSettings({ policy })
        await A.appendLog(localDataDir, `${new Date().toISOString()}  POLICY-UPDATE  ${JSON.stringify(policy)}`)
        return json(res, 200, { saved: { policy }, policy: alertPolicy() })
      },
    },
  ]

  for (const r of routes) {
    ctx.effect(
      () => ctx.webServer.register({ kind: 'exact', path: r.path, auth: 'anonymous', handler: r.handler }),
      `dsh-multi-server-monitor: ${r.path}`,
    )
  }

  // ------------------------------------------------------------------
  // Agent 工具
  // ------------------------------------------------------------------
  ctx.tools.register({
    name: 'multi_server_status',
    description: 'Read this server\'s current CPU, memory, GPU, disk and network usage, '
      + 'with the top services or containers behind each resource. '
      + 'Use when the user asks how the server is doing or why something feels slow.',
    parameters: {
      type: 'object',
      properties: {
        host: { type: 'string', description: 'Host name to read. Omit to get every monitored host.' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render(_args, v) {
        if (v?.hosts) {
          const lines = [`${v.hosts.length} host(s) monitored:`]
          for (const h of v.hosts) {
            const m = h.metrics
            lines.push(m
              ? `- ${h.label} (${h.kind}) ${h.status}: CPU ${m.cpu_util ?? '—'}%, GPU ${m.gpu_util ?? '—'}%, `
                + `memory ${m.mem_used_pct ?? '—'}%, disk ${m.disk_used_pct ?? '—'}%`
              : `- ${h.label} (${h.kind}) ${h.status}${h.error ? `: ${h.error}` : ''}`)
          }
          return [{ type: 'text', text: lines.join('\n') }]
        }
        if (!v?.ok) return [{ type: 'text', text: `No sample yet${v?.error ? `: ${v.error}` : '.'}` }]
        const r = v.record
        const lines = [
          `Host ${r.host}, ${r.ncpu} cores, sampled ${r.ts}`,
          `CPU ${r.cpu?.util ?? '—'}% (iowait ${r.cpu?.iowait ?? '—'}%, load ${r.load?.load1 ?? '—'})`,
          `Memory ${r.mem?.used_pct ?? '—'}% (${Math.round((r.mem?.avail || 0) / 2 ** 30)} GiB available)`,
        ]
        for (const g of r.gpu || []) {
          lines.push(`GPU${g.index} util ${g.util_pct ?? '—'}% mem ${g.mem_used_pct ?? '—'}% ${g.temp_c ?? '—'}°C`)
        }
        for (const d of (r.disks || []).slice(0, 8)) {
          lines.push(`Disk ${d.mount} ${d.used_pct ?? '—'}%`)
        }
        if (r.net?.tcp?.retrans_pct !== undefined && r.net.tcp.retrans_pct !== null) {
          lines.push(`TCP retransmission ${r.net.tcp.retrans_pct}%`)
        }
        const top = (arr, fn) => (arr || []).slice(0, 4).map(fn).join(', ')
        if (r.attr?.cpu_units?.length) {
          lines.push(`Top CPU: ${top(r.attr.cpu_units, (u) => `${u.name} ${u.cpu_cores} cores`)}`)
        }
        if (r.attr?.mem_units?.length) {
          lines.push(`Top memory: ${top(r.attr.mem_units, (u) => `${u.name} ${(u.mem_bytes / 2 ** 30).toFixed(1)} GiB`)}`)
        }
        if (r.attr?.gpu_units?.length) {
          lines.push(`Top GPU: ${top(r.attr.gpu_units, (u) => `${u.name} ${(u.gpu_mem_mb / 1024).toFixed(0)} GiB`)}`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args) {
      const wanted = String(args?.host || '').trim()
      if (!wanted) {
        // 不指定主机：给一份全部主机的概览，比只报本机更有用
        return { hosts: hostSummaryList() }
      }
      const rt = runtimes.get(wanted)
      if (!rt) {
        return { ok: false, error: `没有名为 ${wanted} 的主机`, hosts: hostSummaryList() }
      }
      return {
        ok: Boolean(rt.lastRecord),
        error: rt.lastError,
        record: rt.lastRecord,
        capabilities: {
          ...(rt.caps || rt.host.caps || {}),
          raid_installer: raidInstallerPath,
        },
      }
    },
  })

  ctx.tools.register({
    name: 'multi_server_incidents',
    description: 'List past threshold breaches recorded by the server monitor, newest first, '
      + 'each with the value that breached and the service or container attributed as the cause. '
      + 'Use when the user asks what went wrong recently or wants to investigate past spikes.',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Maximum incidents to return, 1 through 50. Defaults to 10.' },
        host: { type: 'string', description: 'Host name. Omit for the local host.' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render(_args, v) {
        if (!v?.incidents?.length) return [{ type: 'text', text: 'No incidents recorded.' }]
        const lines = [`${v.count} incident(s), newest first:`]
        for (const i of v.incidents) {
          lines.push(`- ${i.created_at} ${i.level} ${i.key} = ${i.value} (limit ${i.limit})`
            + (i.top_cause ? `, cause ${i.top_cause}${i.top_share !== null ? ` (${i.top_share}%)` : ''}` : ''))
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args) {
      const limit = Math.min(50, Math.max(1, Number(args?.limit) || 10))
      const rt = runtimeOf(args?.host || '')
      const items = await listIncidents(rt ? rt.dataDir : localDataDir, limit)
      return { count: items.length, incidents: items }
    },
  })
}

/** 递归读取事件快照。 */
async function listIncidents(dataDir, limit) {
  const root = join(dataDir, 'incidents')
  const out = []
  async function walk(dir, depth) {
    if (depth > 4 || out.length >= limit * 4) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const full = join(dir, e.name)
      if (e.isDirectory()) {
        await walk(full, depth + 1)
      } else if (e.name.endsWith('.json')) {
        try {
          const data = JSON.parse(await readFile(full, 'utf8'))
          const a = data.alert || {}
          out.push({
            id: data.incident_id || e.name.replace(/\.json$/, ''),
            created_at: data.created_at,
            key: a.key,
            level: a.level,
            value: a.value,
            limit: a.limit,
            top_cause: data.attribution?.units?.[0]?.name ?? null,
            top_share: data.attribution?.top_share_pct ?? null,
            image: data.attribution?.units?.[0]?.image ?? null,
            path: full,
          })
        } catch {
          continue
        }
      }
    }
  }
  await walk(root, 0)
  out.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
  return out.slice(0, limit)
}

/** 主机总览里用的磁盘占用：按块设备去重后取最满的那块。 */
function maxDiskPct(disks) {
  if (!Array.isArray(disks) || disks.length === 0) return null
  const byDev = new Map()
  for (const d of disks) {
    if (!d || d.block_dev === undefined || d.used_pct === null || d.used_pct === undefined) continue
    const prev = byDev.get(d.block_dev)
    if (prev === undefined || d.used_pct > prev) byDev.set(d.block_dev, d.used_pct)
  }
  let max = null
  for (const v of byDev.values()) if (max === null || v > max) max = v
  return max
}

/** 主机总览的 GPU 利用率：多卡取最忙的那张，没有 GPU 返回 null。 */
function maxGpuUtil(gpus) {
  if (!Array.isArray(gpus) || gpus.length === 0) return null
  let max = null
  for (const g of gpus) {
    const v = g?.util_pct
    if (v === null || v === undefined || !Number.isFinite(Number(v))) continue
    if (max === null || Number(v) > max) max = Number(v)
  }
  return max
}

/** 主机总览的 GPU 显存占用：多卡取最高，只用于悬停提示。 */
function maxGpuMem(gpus) {
  if (!Array.isArray(gpus) || gpus.length === 0) return null
  let max = null
  for (const g of gpus) {
    const v = g?.mem_used_pct
    if (v === null || v === undefined || !Number.isFinite(Number(v))) continue
    if (max === null || Number(v) > max) max = Number(v)
  }
  return max
}

/**
 * 磁盘合计口径：按块设备去重后，已用 / 总容量。
 *
 * 必须按块设备去重：/、/tmp、/var/tmp 往往是同一个分区（/dev/nvme0n1p2），
 * 直接求和会把同一块盘算好几遍。同一块盘有多个挂载点时保留路径最短的那个。
 *
 * 看板实时概览卡的 DiskCard 用同一套算法；两处口径必须一致，
 * 否则总览表显示 60%、概览卡显示 6%，用户会以为其中一处算错了。
 */
function aggregateDiskPct(disks) {
  if (!Array.isArray(disks) || disks.length === 0) return null
  const byDev = new Map()
  for (const d of disks) {
    if (!d || d.used_pct === null || d.used_pct === undefined) continue
    const key = d.block_dev || d.dev || d.mount
    const prev = byDev.get(key)
    if (!prev || String(d.mount).length < String(prev.mount).length) byDev.set(key, d)
  }
  let total = 0
  let used = 0
  for (const d of byDev.values()) {
    total += Number(d.total_bytes) || 0
    used += Number(d.used_bytes) || 0
  }
  if (total <= 0) return null
  return Math.round((used / total) * 10000) / 100
}

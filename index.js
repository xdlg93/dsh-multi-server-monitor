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

import { readFile, writeFile, mkdir, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir, hostname } from 'node:os'
import z from '@deepseek-ai/schemastery'

import { Sampler } from './src/sampler.js'
import { LocalHost, probeLocalCapabilities } from './src/host.js'
import { buildTrend } from './src/trend.js'
import { computeBaseline, RULES as BASELINE_RULES } from './src/baseline.js'
import * as A from './src/alert.js'
import { adaptiveThresholds, describeAdaptive } from './src/adaptive.js'

export const name = 'dsh-multi-server-monitor'

export const inject = ['webServer', 'tools', 'timer']

export const Config = z.object({
  dataDir: z.string().default(''),
  intervalSeconds: z.number().default(60),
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
  const baselineMinHours = Math.max(1, Number(live(config, 'baselineMinHours', 24)))
  const windowSec = Math.max(0.2, Number(live(config, 'sampleWindowSeconds', 1)))

  await mkdir(join(dataDir, 'metrics'), { recursive: true })
  await mkdir(join(dataDir, 'incidents'), { recursive: true })

  // ------------------------------------------------------------------
  // 能力探测（阈值初始化需要核数与内存总量）
  // ------------------------------------------------------------------
  const localHost = new LocalHost(null)
  const cap = await probeLocalCapabilities()
  localHost.caps = cap
  if (!live(config, 'enableGpu', true)) cap.nvidia = false
  if (!live(config, 'enableDocker', true)) cap.docker = false

  // 阈值文件：用户可以在看板里改，也可以直接编辑。
  // 首次安装时按机器规格生成初始值，而不是用一套硬编码的通用值——
  // 384 核机器和 4 核 VPS 用同一个 CPU 阈值必然有一边不准。
  const thresholdsPath = join(dataDir, 'thresholds.json')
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

  // 算法版本：改动推荐逻辑时递增，旧缓存自动失效
  const BASELINE_ALGO_VERSION = 2

  const BASELINE_DEFAULT = {
    startAt: null,        // 固定窗口起点（毫秒）
    status: 'collecting', // collecting | ready | applied | dismissed
    result: null,         // 缓存的推荐结果
    appliedAt: null,
    appliedKeys: null,
    lastComputedAt: null,
  }

  /** 读基线状态；没有就按「首次采集时间」初始化。 */
  async function loadBaseline() {
    const st = await A.loadState(dataDir)
    if (st.baseline && typeof st.baseline === 'object') {
      return { ...BASELINE_DEFAULT, ...st.baseline }
    }
    // 首次运行：起点取最早一条采集记录，没有就用现在
    let startAt = Date.now()
    try {
      const dir = join(dataDir, 'metrics')
      const files = (await readdir(dir)).filter((f) => f.startsWith('metrics-') && f.endsWith('.jsonl')).sort()
      if (files.length > 0) {
        const raw = await readFile(join(dir, files[0]), 'utf8')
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

  /** 修改并持久化基线状态。 */
  async function updateBaseline(mutate) {
    const st = await A.loadState(dataDir)
    const bs = { ...BASELINE_DEFAULT, ...(st.baseline || {}) }
    if (!bs.startAt) {
      bs.startAt = (await loadBaseline()).startAt
    }
    mutate(bs)
    st.baseline = bs
    await A.saveState(dataDir, st)
    return bs
  }

  /**
   * 看板读的基线视图：状态 + 缓存结果。
   * 已忽略时不再计算，省掉一次文件扫描。
   */
  async function baselineView() {
    const bs = await loadBaseline()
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
      // 过期缓存：重算一次再返回
      await refreshBaselineCache({ force: true })
      const fresh = await loadBaseline()
      return { ...fresh, result: fresh.result }
    }
    const result = await computeBaseline({
      dataDir,
      startAt: bs.startAt,
      currentThresholds: thresholds,
      minHours: baselineMinHours,
      intervalSeconds: intervalSec,
    })
    return { ...bs, result }
  }

  /** 每小时在采集循环里跑一次，把结果缓存下来，避免每次打开看板都重算。 */
  async function refreshBaselineCache(opts = {}) {
    const bs = await loadBaseline()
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
      dataDir,
      startAt: bs.startAt,
      currentThresholds: thresholds,
      minHours: baselineMinHours,
      intervalSeconds: intervalSec,
    })
    result.algo_version = BASELINE_ALGO_VERSION
    await updateBaseline((s) => {
      s.result = result
      s.lastComputedAt = now
      // 就绪后固定为 ready，不因为后续数据变化而退回 collecting
      if (result.ready && s.status === 'collecting') s.status = 'ready'
    })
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
  const sampler = new Sampler(localHost, cap)
  let running = false
  let lastRecord = null
  let lastError = null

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

  async function writeMetrics(rec) {
    const d = new Date()
    const p = (n) => String(n).padStart(2, '0')
    const day = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
    const { appendFile } = await import('node:fs/promises')
    await appendFile(
      join(dataDir, 'metrics', `metrics-${day}.jsonl`),
      `${JSON.stringify(rec)}\n`,
      'utf8',
    )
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

  async function tick() {
    if (running) return
    running = true
    try {
      await sampler.snapshot()
      await new Promise((r) => setTimeout(r, windowSec * 1000))
      const rec = await sampler.sample({
        host: hostName,
        // PSS 需要 root 才读得到 smaps_rollup；非 root 时只能退化成 RSS，
        // 看板会按记录里的 source 字段如实标注口径。
        pss: cap.can_pss && live(config, 'enablePss', false),
      })
      lastRecord = rec
      lastError = null

      const state = await A.loadState(dataDir)

      // TCP 重传率走滑动窗口，写进记录供判定与趋势图使用。
      // 必须在 writeMetrics 之前算好，否则落盘记录里这个字段永远是空的。
      const rt = A.rollingRetrans(state, rec.net?.tcp)
      if (rec.net?.tcp) rec.net.tcp.retrans_pct = rt

      await writeMetrics(rec)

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
        thresholds,
      }
      const { firing, recovered } = A.evaluate(rec, cfg, state)

      for (const r of recovered) {
        await A.appendLog(dataDir, `${new Date().toISOString()}  RECOVER  ${r.key} value=${r.value}`)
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
            paths[a.key] = await A.writeIncident(dataDir, rec, a, attrs[a.key], context)
          } catch {
            paths[a.key] = null
          }
        }

        // 每日上限
        const limit = Number(cfg.alert.daily_limit ?? 0)
        const today = new Date().toISOString().slice(0, 10)
        const sentToday = (state.push_log || []).filter(
          (p) => p.day === today && p.status === 'sent',
        ).length

        let pushResult
        let reason
        if (limit > 0 && sentToday >= limit) {
          reason = `已达每日上限 ${limit} 次，仅记录不推送`
          pushResult = { status: 'skipped', reason }
        } else {
          const text = A.renderMessage(firing, attrs, hostName)
          pushResult = await pushMessage(text, rec)
          if (pushResult.status === 'sent' || pushResult.status === 'queued') {
            for (const a of firing) {
              state.alerts[a.key].last_push = new Date().toISOString()
            }
          }
          reason = pushResult.reason || pushResult.status
        }

        state.push_log = [...(state.push_log || []), {
          at: new Date().toISOString(),
          day: today,
          status: pushResult.status,
          alerts: firing.map((a) => a.key),
          reason,
        }].slice(-500)

        const lines = [`${new Date().toISOString()}  ALERT  ${reason}`]
        for (const a of firing) {
          const at = attrs[a.key]
          lines.push(`  ${a.level.padEnd(8)} ${a.key.padEnd(28)} value=${a.value} limit=${a.limit}`
            + ` top=${at.units[0]?.name ?? '-'} share=${at.top_share_pct ?? '-'}%`)
          if (paths[a.key]) lines.push(`           现场: ${paths[a.key]}`)
        }
        await A.appendLog(dataDir, lines.join('\n'))
      }

      await A.saveState(dataDir, state)

      // 基线缓存：每小时算一次，避免每次打开看板都重扫文件
      try {
        await refreshBaselineCache()
      } catch (e) {
        ctx.logger?.warn?.('dsh-multi-server-monitor: 基线计算失败 %s', String(e?.message || e))
      }

      // 保留策略
      const storage = live(config, 'storage', {}) || {}
      await A.purgeMetrics(dataDir, storage.metricsRetentionDays ?? 14)
      await A.purgeIncidents(dataDir, storage.incidentsRetentionDays ?? 90)
      await A.rotateLog(dataDir, storage.logMaxBytes ?? 10 * 1024 * 1024, storage.logKeep ?? 5)
    } catch (e) {
      lastError = String(e?.message || e)
      ctx.logger?.warn?.('dsh-multi-server-monitor: 采集失败 %s', lastError)
    } finally {
      running = false
    }
  }

  // 启动后先跑一次，之后按 interval 循环
  ctx.effect(() => {
    const dispose = ctx.timer.interval(() => { tick() }, intervalSec * 1000)
    setTimeout(() => { tick() }, 1500)
    return dispose
  }, 'dsh-multi-server-monitor: collect loop')

  // ------------------------------------------------------------------
  // API 路由
  // ------------------------------------------------------------------
  const routes = [
    {
      path: `${ROUTE_PREFIX}/summary`,
      async handler(req, res) {
        if (!isLoopback(req)) return json(res, 403, { error: 'loopback-only' })
        const state = await A.loadState(dataDir)
        return json(res, 200, {
          ok: Boolean(lastRecord),
          record: lastRecord,
          error: lastError,
          capabilities: cap,
          thresholds,
          thresholds_initialized: thresholdsInitialized,
          adaptive_note: adaptiveNote,
          host: hostName,
          interval_seconds: intervalSec,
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
      path: `${ROUTE_PREFIX}/refresh`,
      async handler(req, res) {
        if (!isLoopback(req)) return json(res, 403, { error: 'loopback-only' })
        if (req.method !== 'POST') return json(res, 405, { error: 'method-not-allowed' })
        try {
          // 立即跑一次完整采集（快照 + 1 秒窗口 + 差分 + 告警判定），
          // 而不是只把内存里的 lastRecord 再返回一遍。
          const before = lastRecord?.ts_ms ?? 0
          await tick()
          // 手动刷新时不受节流限制，立即重算基线
          await refreshBaselineCache({ force: true }).catch(() => {})
          return json(res, 200, {
            ok: Boolean(lastRecord),
            refreshed: (lastRecord?.ts_ms ?? 0) > before,
            record: lastRecord,
            error: lastError,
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
        const items = await listIncidents(dataDir, 30)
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
          const trend = await buildTrend({ dataDir, range, metrics, thresholds })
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
        if (req.method === 'GET') return json(res, 200, { thresholds })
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
        const next = { ...thresholds }
        for (const [k, v] of Object.entries(updates)) {
          if (!(k in A.DEFAULT_THRESHOLDS)) continue
          const warn = v?.warn === '' || v?.warn === null ? null : Number(v?.warn)
          const crit = v?.crit === '' || v?.crit === null ? null : Number(v?.crit)
          if (warn !== null && !Number.isFinite(warn)) continue
          if (crit !== null && !Number.isFinite(crit)) continue
          if (warn !== null && crit !== null && warn > crit) {
            return json(res, 422, { error: `warn 不能大于 crit（${k}）` })
          }
          next[k] = { warn, crit }
        }
        thresholds = next
        await writeFile(thresholdsPath, JSON.stringify(thresholds, null, 2), 'utf8')
        return json(res, 200, { saved: Object.keys(updates), thresholds })
      },
    },
    {
      path: `${ROUTE_PREFIX}/baseline`,
      async handler(req, res) {
        if (!isLoopback(req)) return json(res, 403, { error: 'loopback-only' })
        try {
          return json(res, 200, await baselineView())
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
          const b = await baselineView()
          if (!b.result || !b.result.ready) {
            return json(res, 409, { error: b.result?.reason || '基线尚未就绪', ready: false })
          }
          const only = Array.isArray(payload?.keys) && payload.keys.length
            ? new Set(payload.keys)
            : null
          const next = { ...thresholds }
          const applied = []
          for (const [key, rec] of Object.entries(b.result.recommendations)) {
            if (only && !only.has(key)) continue
            next[key] = { warn: rec.warn, crit: rec.crit }
            applied.push(key)
          }
          if (applied.length === 0) {
            return json(res, 400, { error: '没有可应用的推荐项' })
          }
          thresholds = next
          await writeFile(thresholdsPath, JSON.stringify(thresholds, null, 2), 'utf8')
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
          })
          await A.appendLog(dataDir, `${new Date().toISOString()}  BASELINE-APPLY  ${applied.length} 项`)
          return json(res, 200, { applied, thresholds, baseline: await baselineView() })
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
          // 以「现在」为新起点重新采 24 小时；旧结果作废
          await updateBaseline((bs) => {
            bs.startAt = Date.now()
            bs.status = 'collecting'
            bs.result = null
            bs.appliedAt = null
            bs.appliedKeys = null
            bs.lastComputedAt = null
          })
          await A.appendLog(dataDir, `${new Date().toISOString()}  BASELINE-RESTART`)
          return json(res, 200, { baseline: await baselineView() })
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
          await updateBaseline((bs) => { bs.status = 'dismissed' })
          await A.appendLog(dataDir, `${new Date().toISOString()}  BASELINE-DISMISS`)
          return json(res, 200, { baseline: await baselineView() })
        } catch (e) {
          return json(res, 500, { error: String(e?.message || e) })
        }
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
        await A.appendLog(dataDir, `${new Date().toISOString()}  POLICY-UPDATE  ${JSON.stringify(policy)}`)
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
    name: 'server_status',
    description: 'Read this server\'s current CPU, memory, GPU, disk and network usage, '
      + 'with the top services or containers behind each resource. '
      + 'Use when the user asks how the server is doing or why something feels slow.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object' },
      render(_args, v) {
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
    async execute() {
      return {
        ok: Boolean(lastRecord),
        error: lastError,
        record: lastRecord,
        capabilities: cap,
      }
    },
  })

  ctx.tools.register({
    name: 'server_incidents',
    description: 'List past threshold breaches recorded by the server monitor, newest first, '
      + 'each with the value that breached and the service or container attributed as the cause. '
      + 'Use when the user asks what went wrong recently or wants to investigate past spikes.',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Maximum incidents to return, 1 through 50. Defaults to 10.' },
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
      const items = await listIncidents(dataDir, limit)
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

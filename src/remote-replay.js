/**
 * 离线回放远端 spool 里按时间排好序的原始快照，产出与 Sampler.sample() 相同形状的记录。
 *
 * 约束：
 *   - 不发起 SSH、不读本机 /proc、不写盘：所有数据都来自传入的原始快照文本。
 *   - 时间戳与采样窗口用快照 META 里的远端时间，而不是本地 Date.now()。
 *   - 第一份有效快照只作基线，不产出记录；重复、倒退或无法解析的快照跳过并记入 errors，
 *     基线保持为上一份有效快照。
 *
 * 返回 { records, errors }：records 是逐份差分记录，errors 是 [{ index, reason }]。
 */

import * as R from './remote-parse.js'
import { Sampler } from './sampler.js'

/**
 * 把单份输入统一成 { snap, caps }。
 * 输入可以是 remote-probe.sh 原始文本，也可以是 parseRemoteSnapshot 的结果或其 snap 对象。
 */
function normalizeInput(item) {
  if (typeof item === 'string') {
    const parsed = R.parseRemoteSnapshot(item)
    if (!parsed) return { error: '缺少 META 段' }
    return { snap: parsed, caps: parsed.caps }
  }
  if (!item || typeof item !== 'object') return { error: '不是快照文本或对象' }
  if (item.snap && typeof item.snap === 'object') {
    const snap = item.snap
    if (!snap.meta || typeof snap.meta !== 'object') return { error: '缺少 meta 字段' }
    return { snap, caps: item.caps || R.capabilitiesFromMeta(snap.meta) }
  }
  if (item.meta && typeof item.meta === 'object') {
    return { snap: item, caps: item.caps || R.capabilitiesFromMeta(item.meta) }
  }
  return { error: '缺少 meta 字段' }
}

/** 回放用的只读主机：所有采集函数都从 snap 取数，零星读取一律返回 null。 */
function makeReplayHost(name, snap, caps) {
  return {
    name,
    kind: 'ssh',
    caps,
    snap,
    async read() { return null },
    async exec() { return null },
    async statfs() { return null },
    async listDir() { return null },
  }
}

/** 用现有采集/归因逻辑算出一对快照之间的记录，只把时间字段换回远端时间。 */
async function buildRecord(prev, cur, options) {
  const { hostName, pss } = options
  const host = makeReplayHost(hostName, prev.snap, prev.caps)
  const sampler = new Sampler(host, cur.caps)
  await sampler.snapshot()
  host.snap = cur.snap
  host.caps = cur.caps
  sampler.cap = cur.caps
  const rec = await sampler.sample({ host: hostName, pss })
  const prevTs = prev.snap.meta.ts_ms
  const curTs = cur.snap.meta.ts_ms
  rec.ts = new Date(curTs).toISOString()
  rec.ts_ms = curTs
  rec.elapsed = Math.round((curTs - prevTs)) / 1000
  return rec
}

/**
 * @param {Array<string|object>} inputs 按时间顺序排列的原始快照文本或已解析快照
 * @param {object} options { host 主机名，pss 是否按 PSS 归因（远端默认 false） }
 * @returns {Promise<{records: object[], errors: Array<{index: number, reason: string}>}>}
 */
export async function replayRemoteSnapshots(inputs, options = {}) {
  const hostName = options.host || options.name || 'remote'
  const pss = options.pss === true
  const records = []
  const errors = []
  if (!Array.isArray(inputs)) {
    return { records, errors: [{ index: -1, reason: '快照列表不是数组' }] }
  }

  let prev = null
  for (let index = 0; index < inputs.length; index += 1) {
    let norm
    try {
      norm = normalizeInput(inputs[index])
    } catch (err) {
      errors.push({ index, reason: `解析失败: ${err?.message || err}` })
      continue
    }
    if (norm.error) {
      errors.push({ index, reason: norm.error })
      continue
    }
    const ts = norm.snap.meta?.ts_ms
    if (!Number.isFinite(ts) || ts <= 0) {
      errors.push({ index, reason: 'META 时间戳无效' })
      continue
    }
    if (!prev) {
      prev = norm
      continue
    }
    const prevTs = prev.snap.meta.ts_ms
    if (ts <= prevTs) {
      errors.push({ index, reason: ts === prevTs ? 'META 时间戳重复' : 'META 时间戳倒退' })
      continue
    }
    try {
      const rec = await buildRecord(prev, norm, { hostName, pss })
      records.push(rec)
      prev = norm
    } catch (err) {
      errors.push({ index, reason: `生成记录失败: ${err?.message || err}` })
    }
  }
  return { records, errors }
}

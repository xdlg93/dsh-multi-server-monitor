/**
 * 远端定时缓存（systemd timer + snapshot.sh）的拉取与回放编排。
 *
 * 远端只保存 remote-probe.sh 的原始文本快照；本模块通过 SSH 拉取新文件，
 * 交给 remote-replay 生成与实时采集相同结构的 metrics 记录，并维护
 * sync-state.json 游标与 last-snapshot.txt 基线，避免重复导入。
 *
 * 远端文件是 gzip 文本；拉取时在远端 `gzip -dc` 后以文本传输，
 * 不需要二进制 SSH 通道，也不要求本机安装 gzip 解压库以外的工具。
 */

import { readFile, writeFile, mkdir, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { parseRemoteSnapshot } from './remote-parse.js'
import { replayRemoteSnapshots } from './remote-replay.js'

export const SPOOL_SNAPSHOT_RE = /^snap-[A-Za-z0-9._-]+\.txt\.gz$/

/** 从快照文件名反解 UTC 时间戳；解析失败返回 null。 */
export function snapshotNameToTs(name) {
  const m = /^snap-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})?Z\.txt\.gz$/.exec(String(name || ''))
  if (!m) return null
  const ms = Number(m[7] || 0)
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]),
    Number(m[4]), Number(m[5]), Number(m[6]), ms)
}
const BEGIN_MARK = '@@__DSH_SPOOL_BEGIN__@@'
const END_MARK = '@@__DSH_SPOOL_END__@@'
const MAX_FETCH_TIMEOUT_MS = 120000

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

function syncStatePath(dataDir) {
  return join(dataDir, 'sync-state.json')
}

function baselinePath(dataDir) {
  return join(dataDir, 'last-snapshot.txt')
}

export async function loadSyncState(dataDir) {
  try {
    const raw = JSON.parse(await readFile(syncStatePath(dataDir), 'utf8'))
    if (raw && typeof raw === 'object') {
      return {
        last_snapshot: typeof raw.last_snapshot === 'string' ? raw.last_snapshot : '',
        last_snapshot_ts_ms: Number(raw.last_snapshot_ts_ms) || null,
        last_sync_at: typeof raw.last_sync_at === 'string' ? raw.last_sync_at : null,
        last_error: typeof raw.last_error === 'string' ? raw.last_error : '',
      }
    }
  } catch {
    // 还没有同步过
  }
  return { last_snapshot: '', last_snapshot_ts_ms: null, last_sync_at: null, last_error: '' }
}

export async function saveSyncState(dataDir, state) {
  await mkdir(dataDir, { recursive: true })
  const target = syncStatePath(dataDir)
  const tmp = `${target}.tmp`
  await writeFile(tmp, JSON.stringify(state, null, 2), 'utf8')
  await rename(tmp, target)
}

async function loadBaselineText(dataDir) {
  try {
    return await readFile(baselinePath(dataDir), 'utf8')
  } catch {
    return ''
  }
}

async function saveBaselineText(dataDir, text) {
  await mkdir(dataDir, { recursive: true })
  const target = baselinePath(dataDir)
  const tmp = `${target}.tmp`
  await writeFile(tmp, text, 'utf8')
  await rename(tmp, target)
}

/**
 * 列出远端 spool 中的快照文件名；按时间排序（文件名固定宽度 UTC 时间）。
 * 返回 null 表示 SSH 命令失败，空数组表示没有文件。
 */
export async function listRemoteSnapshots(host, spoolDir) {
  if (!host || typeof host.exec !== 'function') return null
  const script = [
    'dir=$1',
    'if [ -d "$dir" ]; then',
    '  for f in "$dir"/snap-*.txt.gz; do',
    '    [ -f "$f" ] || continue',
    '    printf "%s\\n" "${f##*/}"',
    '  done',
    'fi',
  ].join('\n')
  const out = await host.exec(['sh', '-c', script, 'dsh', spoolDir], 15000)
  if (out === null) return null
  return String(out)
    .split('\n')
    .map((x) => x.trim())
    .filter((x) => x && SPOOL_SNAPSHOT_RE.test(x))
    .sort()
}

/** 一次 SSH 取回一批快照文本，按传入顺序返回 [{ name, text }]。 */
export async function fetchRemoteSnapshots(host, spoolDir, names) {
  if (!host || typeof host.exec !== 'function') throw new Error('主机不支持 SSH 执行')
  if (!Array.isArray(names) || names.length === 0) return []
  for (const n of names) {
    if (!SPOOL_SNAPSHOT_RE.test(n)) throw new Error(`非法远端快照文件名: ${n}`)
  }
  const script = [
    'dir=$1',
    'shift',
    'for name in "$@"; do',
    '  printf "%s %s\\n" "@@__DSH_SPOOL_BEGIN__@@" "$name"',
    '  f="$dir/$name"',
    '  if [ -f "$f" ]; then gzip -dc "$f" 2>/dev/null || true; fi',
    '  printf "\\n%s\\n" "@@__DSH_SPOOL_END__@@"',
    'done',
  ].join('\n')
  const timeoutMs = Math.min(MAX_FETCH_TIMEOUT_MS, 20000 + names.length * 1500)
  const out = await host.exec(['sh', '-c', script, 'dsh', spoolDir, ...names], timeoutMs)
  if (out === null) throw new Error('拉取远端快照失败')

  const result = []
  let pos = 0
  while (pos < out.length) {
    const begin = out.indexOf(BEGIN_MARK, pos)
    if (begin < 0) break
    const nameStart = begin + BEGIN_MARK.length + 1
    const nl = out.indexOf('\n', begin)
    if (nl < 0) break
    const name = out.slice(nameStart, nl).trim()
    const end = out.indexOf(END_MARK, nl)
    if (end < 0) break
    let text = out.slice(nl + 1, end)
    if (text.endsWith('\n')) text = text.slice(0, -1)
    result.push({ name, text })
    pos = end + END_MARK.length
  }
  return result
}

function snapshotTs(text) {
  try {
    const parsed = parseRemoteSnapshot(text)
    const ts = Number(parsed?.meta?.ts_ms)
    return Number.isFinite(ts) && ts > 0 ? ts : null
  } catch {
    return null
  }
}

/**
 * 同步一台远端主机的新快照。
 *
 * options:
 *   host, hostName, dataDir, spoolDir
 *   batchSize (默认 100), maxFiles (默认 5000)
 *   onBatch(records, meta)  每批回放完成后调用；meta = { files, errors }
 *
 * 返回 { files, records, errors, state }。SSH 失败时抛错，调用方计入主机失败。
 */
export async function syncRemoteSpool(options = {}) {
  const { host, hostName, dataDir, spoolDir } = options
  const batchSize = Math.max(1, Number(options.batchSize) || 100)
  const maxFiles = Math.max(1, Number(options.maxFiles) || 5000)
  const onBatch = typeof options.onBatch === 'function' ? options.onBatch : async () => {}

  const state = await loadSyncState(dataDir)
  const allNames = await listRemoteSnapshots(host, spoolDir)
  if (allNames === null) {
    throw new Error(host?.lastError || '无法列出远端快照目录')
  }
  let pending
  if (Number.isFinite(Number(options.sinceTs)) && Number(options.sinceTs) > 0) {
    // 自动补拉某个时间点之后的缓存：从第一份 >= sinceTs 的快照多取一份前驱作基线，
    // 不依赖长期维护的游标（停机/掉线期间游标可能已经落后）。
    const since = Number(options.sinceTs)
    const idx = allNames.findIndex((n) => {
      const t = snapshotNameToTs(n)
      return t !== null && t >= since
    })
    pending = idx < 0 ? [] : allNames.slice(Math.max(0, idx - 1)).slice(0, maxFiles)
  } else {
    pending = allNames.filter((n) => !state.last_snapshot || n > state.last_snapshot).slice(0, maxFiles)
  }
  let summary = { files: 0, records: 0, errors: 0, state, pending: pending.length }

  if (pending.length === 0) {
    state.last_error = ''
    await saveSyncState(dataDir, state)
    summary.state = state
    return summary
  }

  let baselineText = await loadBaselineText(dataDir)
  let baselineTs = baselineText ? snapshotTs(baselineText) : null
  // 本地基线缺失但游标已有值时，尝试把上次文件重新取来当基线，
  // 避免恢复后的第一条快照被当成基线而白白丢掉一个差分记录。
  if ((!baselineText || baselineTs === null) && state.last_snapshot && allNames.includes(state.last_snapshot)) {
    try {
      const one = await fetchRemoteSnapshots(host, spoolDir, [state.last_snapshot])
      const t = one[0]?.text || ''
      const ts = snapshotTs(t)
      if (ts !== null) {
        baselineText = t
        baselineTs = ts
        await saveBaselineText(dataDir, t)
      }
    } catch {
      // 基线拿不到时仍可把本批第一份当基线
    }
  }

  for (let i = 0; i < pending.length; i += batchSize) {
    const chunk = pending.slice(i, i + batchSize)
    const fetched = await fetchRemoteSnapshots(host, spoolDir, chunk)
    if (fetched.length !== chunk.length) {
      throw new Error(`远端快照返回数量不一致（请求 ${chunk.length}，收到 ${fetched.length}）`)
    }

    const valid = []
    const errors = []
    for (const item of fetched) {
      const ts = snapshotTs(item.text)
      if (ts === null) {
        errors.push({ name: item.name, reason: '快照缺少有效 META 时间戳' })
        continue
      }
      if (baselineTs !== null && ts <= baselineTs) {
        errors.push({ name: item.name, reason: '快照时间戳重复或倒退' })
        continue
      }
      valid.push({ name: item.name, text: item.text, ts })
    }

    const inputs = baselineText && baselineTs !== null
      ? [baselineText, ...valid.map((v) => v.text)]
      : valid.map((v) => v.text)
    const { records, errors: replayErrors } = await replayRemoteSnapshots(inputs, {
      host: hostName || host?.name || 'remote',
    })
    for (const e of replayErrors) {
      errors.push({ name: chunk[Math.min(chunk.length - 1, Math.max(0, e.index))] || '?', reason: e.reason })
    }
    if (records.length > 0) {
      await onBatch(records, { files: chunk, errors })
      summary.records += records.length
    }

    // 只把最后一份有效且时间前进的快照作为下一批基线。
    const lastValid = valid[valid.length - 1]
    if (lastValid) {
      baselineText = lastValid.text
      baselineTs = lastValid.ts
      await saveBaselineText(dataDir, lastValid.text)
      state.last_snapshot_ts_ms = lastValid.ts
    }
    state.last_snapshot = chunk[chunk.length - 1]
    state.last_sync_at = new Date().toISOString()
    state.last_error = errors.length ? errors.map((e) => `${e.name}:${e.reason}`).join('; ').slice(0, 500) : ''
    await saveSyncState(dataDir, state)
    summary.files += chunk.length
    summary.errors += errors.length
  }

  summary.state = state
  return summary
}

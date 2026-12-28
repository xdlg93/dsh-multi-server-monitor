/**
 * 主机清单：本地 + 若干台 SSH 远程。
 *
 * 存在 $DSH_HOME/dsh-multi-server-monitor/hosts.json。
 * 只保存非敏感信息：不存密码、不存私钥内容，只存私钥路径。
 * 密码认证请用户先配好免密登录（ssh-copy-id）。
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { normalizeTrafficConfig, validateTrafficConfig } from './vnstat.js'

export const HOSTS_VERSION = 1

/** 主机名只允许字母数字和 - _ .，因为它会出现在目录名里。 */
export const HOST_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/

/**
 * 显示名允许更宽松的字符：中文、空格、括号都行，因为它只出现在面板上。
 * 目录名（name）在首次添加时定下，之后改名只动 label，不动目录。
 */
export const HOST_LABEL_RE = /^[^\n\r\0/\\]{1,32}$/

export const DEFAULT_SPOOL_DIR = '/var/lib/dsh-monitor/spool'
export const DEFAULT_SPOOL_RETENTION_DAYS = 7
export const SPOOL_DIR_RE = /^(?:\/|~\/)[A-Za-z0-9._/-]{1,199}$/

export function normalizeSpoolConfig(input = {}) {
  const spoolDir = typeof input?.spoolDir === 'string' && SPOOL_DIR_RE.test(input.spoolDir.trim())
    ? input.spoolDir.trim()
    : DEFAULT_SPOOL_DIR
  const retentionDays = Number.isInteger(Number(input?.retentionDays)) && Number(input.retentionDays) >= 1 && Number(input.retentionDays) <= 365
    ? Number(input.retentionDays)
    : DEFAULT_SPOOL_RETENTION_DAYS
  return { spoolDir, retentionDays }
}

export function hostsPath(dataDir) {
  return join(dataDir, 'hosts.json')
}

/** 每台主机的数据目录：metrics、incidents、state.json 都按主机隔离。 */
export function hostDataDir(dataDir, name) {
  return join(dataDir, 'hosts', name)
}

/**
 * 读主机清单。没有文件时返回只有本机的默认清单。
 * 本机固定存在且不能被删除，它是这台 DSH 所在的机器。
 */
export async function loadHosts(dataDir, localName = 'local') {
  const p = hostsPath(dataDir)
  let raw = null
  try {
    raw = JSON.parse(await readFile(p, 'utf8'))
  } catch {
    raw = null
  }
  const list = Array.isArray(raw?.hosts) ? raw.hosts : []
  const out = []
  for (const h of list) {
    if (!h || !HOST_NAME_RE.test(String(h.name || ''))) continue
    // label 是面板显示名，name 是目录名与内部标识。老数据没有 label 时用 name。
    const label = typeof h.label === 'string' && HOST_LABEL_RE.test(h.label) ? h.label : h.name
    if (h.kind === 'local') {
      out.push({
        name: h.name, label, kind: 'local',
        enabled: h.enabled !== false, intervalSeconds: h.intervalSeconds ?? null,
        traffic: normalizeTrafficConfig(h.traffic),
      })
      continue
    }
    if (h.kind !== 'ssh' || !h.ssh?.host) continue
    const spool = normalizeSpoolConfig(h)
    out.push({
      name: h.name,
      label,
      kind: 'ssh',
      enabled: h.enabled !== false,
      intervalSeconds: h.intervalSeconds ?? null,
      traffic: normalizeTrafficConfig(h.traffic),
      spoolDir: spool.spoolDir,
      retentionDays: spool.retentionDays,
      ssh: {
        host: String(h.ssh.host),
        port: Number(h.ssh.port) || 22,
        user: h.ssh.user ? String(h.ssh.user) : '',
        keyPath: h.ssh.keyPath ? String(h.ssh.keyPath) : '',
      },
    })
  }
  if (!out.some((h) => h.kind === 'local')) {
    out.unshift({ name: localName, label: localName, kind: 'local', enabled: true, intervalSeconds: null, traffic: normalizeTrafficConfig(null) })
  }
  return { version: HOSTS_VERSION, hosts: out }
}

export async function saveHosts(dataDir, hosts) {
  await mkdir(dataDir, { recursive: true })
  const payload = { version: HOSTS_VERSION, hosts }
  await writeFile(hostsPath(dataDir), JSON.stringify(payload, null, 2), 'utf8')
  return payload
}

/**
 * 校验一条待添加的主机。返回 { ok, error, host }。
 *
 * 边界校验集中在这里：主机名会变成目录名，地址会拼进 ssh 命令，
 * 任何一处不校验都会变成路径穿越或参数注入。
 */
export function validateHost(input, existingNames) {
  const name = String(input?.name || '').trim()
  if (!HOST_NAME_RE.test(name)) {
    return { ok: false, error: '主机名只能用字母、数字和 - _ .，长度 1-32' }
  }
  if (existingNames.includes(name)) {
    return { ok: false, error: `主机名 ${name} 已存在` }
  }
  const host = String(input?.ssh?.host || '').trim()
  if (!host || !/^[A-Za-z0-9._:-]+$/.test(host)) {
    return { ok: false, error: '地址格式不对，只接受域名或 IP' }
  }
  const port = input?.ssh?.port === undefined || input?.ssh?.port === ''
    ? 22
    : Number(input.ssh.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, error: '端口必须在 1-65535 之间' }
  }
  const user = String(input?.ssh?.user || '').trim()
  if (user && !/^[A-Za-z0-9._-]+$/.test(user)) {
    return { ok: false, error: '用户名含非法字符' }
  }
  const keyPath = String(input?.ssh?.keyPath || '').trim()
  if (keyPath && /[\n\r\0]/.test(keyPath)) {
    return { ok: false, error: '私钥路径含非法字符' }
  }
  const interval = input?.intervalSeconds === undefined || input?.intervalSeconds === null
    || input?.intervalSeconds === ''
    ? null
    : Number(input.intervalSeconds)
  if (interval !== null && (!Number.isFinite(interval) || interval < 30 || interval > 3600)) {
    return { ok: false, error: '采集间隔必须在 30-3600 秒之间' }
  }
  const label = String(input?.label || '').trim() || name
  if (!HOST_LABEL_RE.test(label)) {
    return { ok: false, error: '显示名不能含斜杠或换行，长度 1-32' }
  }
  const trafficCheck = validateTrafficConfig(input?.traffic)
  if (!trafficCheck.ok) return { ok: false, error: trafficCheck.error }
  let spoolDir = String(input?.spoolDir ?? DEFAULT_SPOOL_DIR).trim() || DEFAULT_SPOOL_DIR
  if (!SPOOL_DIR_RE.test(spoolDir)) {
    return { ok: false, error: '远端缓存目录格式不对，只接受绝对路径或 ~/ 开头路径' }
  }
  const retentionRaw = input?.retentionDays ?? DEFAULT_SPOOL_RETENTION_DAYS
  const retentionDays = Number(retentionRaw)
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 365) {
    return { ok: false, error: '远端缓存保留天数必须在 1-365 之间' }
  }
  return {
    ok: true,
    host: {
      name,
      label,
      kind: 'ssh',
      enabled: true,
      intervalSeconds: interval,
      traffic: trafficCheck.traffic,
      spoolDir,
      retentionDays,
      ssh: { host, port, user, keyPath },
    },
  }
}

/**
 * SSH 远程主机：用一条 SSH 把整台机器的采样数据取回来，再在本地解析。
 *
 * 为什么不逐个文件读：一台 4000 进程的机器，/proc/*\/stat 加起来 700 KB，
 * 逐文件 SSH 要几千次往返。remote-probe.sh 在远端用 awk 聚合后只剩 44 KB，
 * 一次连接、一次传输就够。
 *
 * 两种取数方式：
 *   fetch()       一次完整快照，采样时用（每轮两次：基线 + 采样）
 *   read(path)    单文件读，给能力探测、cgroup 详情这类零星读取用
 *
 * 约定与 LocalHost 一致：失败返回 null，不抛错。
 */

import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

import * as R from './remote-parse.js'

const PROBE_PATH = join(dirname(fileURLToPath(import.meta.url)), 'remote-probe.sh')

/** 读取随包分发的采集脚本，进程内只读一次。 */
let probeScript = null
async function loadProbeScript() {
  if (probeScript === null) probeScript = await readFile(PROBE_PATH, 'utf8')
  return probeScript
}

function expandHome(p) {
  if (!p) return ''
  return p.startsWith('~/') ? join(homedir(), p.slice(2)) : p
}

/** 把 argv 拼成一条可以安全交给 ssh 的命令行。 */
function shellQuote(argv) {
  return argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${String(a).replace(/'/g, `'\\''`)}'`)).join(' ')
}

/**
 * 单次执行的结果：区分「连不上」和「连上了但脚本失败」。
 * 前者要报给用户看（可能是网络或密钥问题），后者通常是目标机环境问题。
 */
function runSsh(target, command, timeoutMs) {
  const args = [
    '-o', 'BatchMode=yes',           // 不做交互式密码提示，失败就失败
    '-o', `ConnectTimeout=${Math.max(3, Math.min(15, Math.round(timeoutMs / 1000)))}`,
    '-o', 'ServerAliveInterval=5',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-p', String(target.port || 22),
  ]
  if (target.keyPath) args.push('-i', expandHome(target.keyPath))
  args.push(`${target.user ? `${target.user}@` : ''}${target.host}`, command)

  return new Promise((resolve) => {
    execFile('ssh', args, { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const msg = String(stderr || err.message || err).trim().split('\n').slice(-2).join(' ').slice(0, 300)
        resolve({ ok: false, error: msg || 'ssh 执行失败', code: err.code })
        return
      }
      resolve({ ok: true, stdout: String(stdout || '') })
    })
  })
}

/** 把一次快照解析结果缓存在实例上，供采样过程中的零星读取复用。 */
export class SshHost {
  /**
   * @param {string} name 主机标识
   * @param {object} ssh { host, port, user, keyPath }
   * @param {object} options { timeoutMs }
   */
  constructor(name, ssh, options = {}) {
    this.name = name
    this.kind = 'ssh'
    this.ssh = ssh
    this.timeoutMs = options.timeoutMs || 15000
    this.caps = null
    this.snap = null        // 最近一次 fetch 的解析结果
    this.lastError = null
    this.lastOkAt = null
    this.failures = 0
  }

  get target() {
    return this.ssh
  }

  /**
   * 取一次完整快照。失败时返回 null，并把原因记在 lastError。
   *
   * 每次调用都重新建一次 SSH：脚本跑完连接就断了，
   * ControlMaster 那种连接复用在 120 秒一次的节奏下没有收益，反而多一个后台进程。
   */
  async fetch() {
    return this.runProbe(await loadProbeScript())
  }

  async runProbe(script) {
    const res = await new Promise((resolve) => {
      const args = [
        '-o', 'BatchMode=yes',
        '-o', `ConnectTimeout=${Math.max(3, Math.min(15, Math.round(this.timeoutMs / 1000)))}`,
        '-o', 'StrictHostKeyChecking=accept-new',
        '-p', String(this.ssh.port || 22),
      ]
      if (this.ssh.keyPath) args.push('-i', expandHome(this.ssh.keyPath))
      args.push(`${this.ssh.user ? `${this.ssh.user}@` : ''}${this.ssh.host}`, 'sh -s')
      const child = execFile('ssh', args, { timeout: this.timeoutMs, maxBuffer: 32 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (err) {
            const msg = String(stderr || err.message || err).trim().split('\n').slice(-2).join(' ').slice(0, 300)
            resolve({ ok: false, error: msg || 'ssh 执行失败' })
            return
          }
          resolve({ ok: true, stdout: String(stdout || '') })
        })
      child.stdin?.end(script)
    })

    if (!res.ok) {
      this.lastError = res.error
      this.failures += 1
      return null
    }
    const sections = R.splitSections(res.stdout)
    if (!sections.META) {
      this.lastError = '远端脚本没有返回 META，可能不是 Linux 或 sh 不兼容'
      this.failures += 1
      return null
    }
    const meta = R.parseMeta(sections.META)
    const parsed = {
      at: Date.now(),
      meta,
      sections,
      cpu: R.parseCpu(sections.CPU),
      load: R.parseLoad(sections.LOAD),
      psi: R.parsePsi(sections.PSI),
      mem: R.parseMemInfo(sections.MEM),
      mounts: R.parseMounts(sections.MOUNTS),
      df: R.parseDf(sections.DF),
      diskstats: sections.DISKSTATS || null,
      netdev: sections.NETDEV || null,
      snmp: sections.SNMP || null,
      procs: R.parseProcs(sections.PROCS),
      cgroups: R.parseCgroups(sections.CGROUPS),
      gpu: R.parseGpu(sections.GPU),
      docker: R.parseDocker(sections.DOCKER),
    }
    this.snap = parsed
    this.lastError = null
    this.failures = 0
    this.lastOkAt = Date.now()
    this.caps = {
      nvidia: meta.nvidia,
      docker: meta.docker,
      vnstat: meta.vnstat,
      cgroup_v2: meta.cgroup_v2,
      psi: meta.psi,
      ncpu: meta.ncpu,
      mem_total_bytes: meta.mem_total_bytes,
      platform: 'linux',
      // 远端按登录用户身份跑脚本；非 root 读不到 smaps_rollup，只能用 RSS
      can_pss: false,
    }
    return parsed
  }

  /** 单文件读：给零星的路径读取用（不参与采样主路径）。 */
  async read(path) {
    const res = await runSsh(this.ssh, `cat ${shellQuote([path])} 2>/dev/null`, 10000)
    return res.ok ? res.stdout : null
  }

  /** 执行命令。返回 stdout，失败返回 null。 */
  async exec(argv, timeoutMs = 10000) {
    const res = await runSsh(this.ssh, shellQuote(argv), timeoutMs)
    return res.ok ? res.stdout : null
  }

  async statfs(mount) {
    const s = this.snap
    if (!s) return null
    return s.df.get(mount) || null
  }

  async listDir() {
    return null
  }
}

/**
 * 连接测试：执行一个最小命令，确认免密登录、sh 可用、能读 /proc。
 * 返回 { ok, detail }，detail 是给人看的失败原因。
 */
export async function testSsh(name, ssh, timeoutMs = 12000) {
  const host = new SshHost(name, ssh, { timeoutMs })
  const res = await runSsh(ssh, 'date +%s%3N; nproc; head -1 /proc/stat', timeoutMs)
  if (!res.ok) return { ok: false, detail: res.error }
  const lines = res.stdout.trim().split('\n')
  const ncpu = Number(lines[1])
  if (!Number.isFinite(ncpu) || ncpu <= 0) {
    return { ok: false, detail: '连上了，但读不到 CPU 核数，可能不是 Linux' }
  }
  return {
    ok: true,
    detail: `${ncpu} 核，${lines[2] ? '可读 /proc/stat' : '无法读 /proc/stat'}`,
    ncpu,
  }
}

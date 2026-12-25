/**
 * 主机抽象：同一套采集代码既能跑本机，也能跑远程 Linux。
 *
 * 数据形状（先定形状再写代码）：
 *
 *   Host {
 *     name          string           主机标识，如 'local' / 'web01'
 *     kind          'local' | 'ssh'
 *     caps          object           能力探测结果（核数、内存总量、有无 GPU/Docker/PSI）
 *     read(path)    -> string|null   读文件，失败返回 null
 *     exec(argv, timeoutMs) -> string|null   执行命令，失败返回 null
 *     statfs(mount) -> object|null   挂载容量
 *     listDir(path) -> string[]|null 列目录
 *   }
 *
 * 约定：所有方法失败都返回 null，不抛错。缺什么就少什么，
 * 这样在容器、虚拟机、老内核、无 GPU 的机器上都能跑。
 *
 * 本机实现直接读文件系统。远程实现不逐个读文件，而是由 remote.js
 * 用一条 SSH 把全部数据取回来再解析，原因见 remote.js 的注释。
 */

import { readFile, readdir, statfs as fsStatfs } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { cpus } from 'node:os'
import { probeVnstat } from './vnstat.js'

const execFileAsync = promisify(execFile)

/** 本机主机：直接读写本地文件系统。 */
export class LocalHost {
  constructor(caps) {
    this.name = 'local'
    this.kind = 'local'
    this.caps = caps
  }

  async read(path) {
    try {
      return await readFile(path, 'utf8')
    } catch {
      return null
    }
  }

  async exec(argv, timeoutMs = 10000) {
    try {
      const { stdout } = await execFileAsync(argv[0], argv.slice(1), {
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
      })
      return stdout
    } catch {
      return null
    }
  }

  async statfs(mount) {
    try {
      return await fsStatfs(mount)
    } catch {
      return null
    }
  }

  async listDir(path) {
    try {
      return await readdir(path)
    } catch {
      return null
    }
  }

  exists(path) {
    return existsSync(path)
  }
}

/**
 * 本机能力探测。
 *
 * 内存总量放在这里而不是采集时再读，是因为阈值初始化要先知道机器规模：
 * 384 核机器和 4 核 VPS 用同一个 CPU 阈值必然有一边不准。
 */
export async function probeLocalCapabilities() {
  const host = new LocalHost(null)
  const [nvidiaBin, dockerBin, meminfo, vnstat] = await Promise.all([
    host.exec(['sh', '-c', 'command -v nvidia-smi'], 3000),
    host.exec(['sh', '-c', 'command -v docker'], 3000),
    host.read('/proc/meminfo'),
    probeVnstat(host),
  ])

  let memTotalBytes = 0
  if (meminfo) {
    const m = meminfo.match(/^MemTotal:\s+(\d+)/m)
    if (m) memTotalBytes = Number(m[1]) * 1024
  }

  // RAID 探测：有没有控制器、有没有 storcli。两者都查一次，
  // 因为「有控制器但没工具」时要在界面上给安装入口。
  const { probeRaid } = await import('./raid.js')
  const raid = await probeRaid(host)

  return {
    nvidia: Boolean(nvidiaBin && nvidiaBin.trim()),
    docker: Boolean(dockerBin && dockerBin.trim()),
    raid,
    vnstat,
    cgroup_v2: existsSync('/sys/fs/cgroup/cgroup.controllers'),
    psi: existsSync('/proc/pressure/memory'),
    ncpu: cpus().length,
    mem_total_bytes: memTotalBytes,
    platform: process.platform,
    // 读 PSS 需要 root（smaps_rollup 要求 PTRACE_MODE_READ），
    // 非 root 时只能退化成 RSS，界面要如实标注口径。
    can_pss: typeof process.getuid === 'function' && process.getuid() === 0,
  }
}

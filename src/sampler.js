/**
 * 一次完整采样的编排。
 *
 * Sampler 先 snapshot() 取基线，等待 interval 后再 sample() 取差分。
 * 这样一次采样内部就有真实的速率窗口，不依赖两次定时器之间的间隔。
 *
 * 时间窗口用主机自己报的时间戳，而不是本地 Date.now()：
 * 远程两次 SSH 往返本身就有一两秒，用本地计时会把 CPU 百分比抬高几十个百分点；
 * 顺带也不受两台机器时钟偏差影响。
 */

import * as C from './collector.js'
import * as A from './attribute.js'
import { readRaid } from './raid.js'

export class Sampler {
  /**
   * @param {object} host host.js 里的 LocalHost 或 SshHost
   * @param {object} capabilities 能力探测结果
   */
  constructor(host, capabilities = {}) {
    this.host = host
    this.cap = capabilities
    this.base = null
    this.t0 = 0
  }

  /** 取基线快照。 */
  async snapshot() {
    const host = this.host
    const [cpu, diskstats, netdev, tcp, procs, gpuProcs] = await Promise.all([
      C.readCpuStat(host),
      C.readDiskStats(host),
      C.readNetDev(host),
      C.readTcpCounters(host),
      A.scanProcesses(host),
      this.cap.nvidia ? C.readGpuProcs(host) : Promise.resolve([]),
    ])
    this.t0 = Date.now()
    this.base = {
      t0: this.t0,
      meta: host.snap?.meta ? { ts_ms: host.snap.meta.ts_ms } : null,
      cpu,
      diskstats,
      netdev,
      tcp,
      procs: new Map(procs.map((p) => [A.procKey(p), p])),
      gpuProcs,
    }
  }

  /**
   * 取差分采样。
   * @param {object} opts
   * @param {string} opts.host 主机名（写进记录，看板按它分组）
   * @param {boolean} opts.pss 是否读 PSS（需 root）
   */
  async sample(opts = {}) {
    const host = this.host
    // 窗口取两次快照的远端时间差：远程两次 SSH 往返本身就有一两秒，
    // 用本地计时会把 CPU 百分比抬高几十个百分点；远端时间戳还顺带抵消了两台机器的时钟偏差。
    const prevRemote = this.base?.meta?.ts_ms
    const curRemote = host.snap?.meta?.ts_ms
    const elapsed = (Number.isFinite(prevRemote) && Number.isFinite(curRemote) && curRemote > prevRemote)
      ? Math.max(0.001, (curRemote - prevRemote) / 1000)
      : Math.max(0.001, (Date.now() - (this.base?.t0 ?? this.t0)) / 1000)
    const ncpu = this.cap.ncpu || 1
    const hostName = opts.host || this.host.name

    const [cpuStat, mem, load, psi, disks, diskstats, netdev, tcp, procs, gpus] = await Promise.all([
      C.readCpuStat(host),
      C.readMemInfo(host),
      C.readLoad(host),
      C.readAllPressure(host),
      C.readDisks(host),
      C.readDiskStats(host),
      C.readNetDev(host),
      C.readTcpCounters(host),
      A.scanProcesses(host),
      this.cap.nvidia ? C.readGpus(host) : Promise.resolve([]),
    ])

    // cgroup 映射：一次扫描拿到所有进程的归属
    const cgroups = new Map()
    await Promise.all(procs.map(async (p) => {
      const cg = await A.readCgroupPath(host, p.pid)
      if (cg) cgroups.set(p.pid, cg)
    }))

    const cpuAttr = A.attributeCpu(this.base.procs, procs, elapsed, ncpu, cgroups)
    const memAttr = await A.attributeMemory(host, procs, cgroups, { pss: opts.pss === true })

    let gpuAttr = []
    let gpuProcs = []
    if (this.cap.nvidia && gpus.length) {
      const [gp, pmon] = await Promise.all([C.readGpuProcs(host), C.readGpuPmon(host)])
      gpuProcs = gp
      // 远程的进程行自带 unit，GPU 归因直接复用，不必再查 cgroup
      const pidUnits = new Map(procs.filter((p) => p.unit).map((p) => [p.pid, p.unit]))
      gpuAttr = A.attributeGpu(gp, pmon, gpus, cgroups, pidUnits)
    }

    // RAID 健康：只有探测到控制器且装了 storcli 才会真的执行命令，
    // 没有就返回 null，不影响其他指标。
    const raid = await readRaid(host, this.cap.raid).catch(() => null)

    const containers = this.cap.docker ? await A.listContainers(host) : []
    A.resolveContainerNames([cpuAttr.units, memAttr, gpuAttr], containers)

    // 网络：物理网卡算阈值，虚拟网卡只做参考
    const netAll = C.netDelta(this.base.netdev, netdev, elapsed)
    const net = {}
    const netVirtual = {}
    for (const [k, v] of Object.entries(netAll)) {
      if (C.VIRTUAL_IFACE.test(k)) {
        if (k !== 'lo') netVirtual[k] = v
      } else {
        net[k] = v
      }
    }

    // TCP：重传率由滑动窗口计算，这里只给原始计数
    let tcpOut = null
    if (tcp && this.base.tcp) {
      const segs = Math.max(0, (tcp.OutSegs || 0) - (this.base.tcp.OutSegs || 0))
      const retr = Math.max(0, (tcp.RetransSegs || 0) - (this.base.tcp.RetransSegs || 0))
      tcpOut = {
        out_segs: segs,
        retrans_segs: retr,
        curr_estab: tcp.CurrEstab ?? null,
      }
    }
    net.tcp = tcpOut

    return {
      ts: new Date().toISOString(),
      ts_ms: Date.now(),
      host: hostName,
      host_kind: this.host.kind,
      elapsed: Math.round(elapsed * 1000) / 1000,
      ncpu,
      cpu: C.cpuDelta(this.base.cpu, cpuStat),
      load,
      psi,
      mem,
      disks,
      disk_io: C.diskIoDelta(this.base.diskstats, diskstats, elapsed),
      net,
      net_virtual: netVirtual,
      gpu: gpus,
      attr: {
        cpu_units: cpuAttr.units,
        cpu_total_cores: cpuAttr.total_cores,
        top_procs: cpuAttr.top_procs,
        mem_units: memAttr,
        gpu_units: gpuAttr,
      },
      raid,
      containers: containers.map((c) => ({ name: c.name, image: c.image, status: c.status })),
      capabilities: this.cap,
    }
  }
}

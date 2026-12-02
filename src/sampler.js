/**
 * 一次完整采样的编排。
 *
 * Sampler 先 snapshot() 取基线，等待 interval 后再 sample() 取差分。
 * 这样一次采样内部就有真实的速率窗口，不依赖两次定时器之间的间隔。
 */

import * as C from './collector.js'
import * as A from './attribute.js'

export class Sampler {
  constructor(capabilities = {}) {
    this.cap = capabilities
    this.base = null
    this.t0 = 0
  }

  /** 取基线快照。 */
  async snapshot() {
    this.t0 = Date.now()
    const [cpu, diskstats, netdev, tcp, procs, gpuProcs] = await Promise.all([
      C.readCpuStat(),
      C.readDiskStats(),
      C.readNetDev(),
      C.readTcpCounters(),
      A.scanProcesses(),
      this.cap.nvidia ? C.readGpuProcs() : Promise.resolve([]),
    ])
    this.base = {
      cpu,
      diskstats,
      netdev,
      tcp,
      procs: new Map(procs.map((p) => [p.pid, p])),
      gpuProcs,
    }
  }

  /**
   * 取差分采样。
   * @param {object} opts
   * @param {string} opts.host 主机名
   * @param {boolean} opts.pss 是否读 PSS（需 root）
   */
  async sample(opts = {}) {
    const elapsed = Math.max(0.001, (Date.now() - this.t0) / 1000)
    const ncpu = this.cap.ncpu || 1
    const host = opts.host || 'local'

    const [cpuStat, mem, load, psi, disks, diskstats, netdev, tcp, procs, gpus] = await Promise.all([
      C.readCpuStat(),
      C.readMemInfo(),
      C.readLoad(),
      C.readAllPressure(),
      C.readDisks(),
      C.readDiskStats(),
      C.readNetDev(),
      C.readTcpCounters(),
      A.scanProcesses(),
      this.cap.nvidia ? C.readGpus() : Promise.resolve([]),
    ])

    // cgroup 映射：一次扫描拿到所有进程的归属
    const cgroups = new Map()
    await Promise.all(procs.map(async (p) => {
      const cg = await A.readCgroupPath(p.pid)
      if (cg) cgroups.set(p.pid, cg)
    }))

    const cpuAttr = A.attributeCpu(this.base.procs, procs, elapsed, ncpu, cgroups)
    const memAttr = await A.attributeMemory(procs, cgroups, { pss: opts.pss !== false })

    let gpuAttr = []
    let gpuProcs = []
    if (this.cap.nvidia && gpus.length) {
      const [gp, pmon] = await Promise.all([C.readGpuProcs(), C.readGpuPmon()])
      gpuProcs = gp
      gpuAttr = A.attributeGpu(gp, pmon, gpus, cgroups)
    }

    const containers = this.cap.docker ? await A.listContainers(C.run) : []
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
      host,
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
      containers: containers.map((c) => ({ name: c.name, image: c.image, status: c.status })),
      capabilities: this.cap,
    }
  }
}

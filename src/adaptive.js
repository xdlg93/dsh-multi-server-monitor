/**
 * 首次安装时的自适应初始阈值。
 *
 * 为什么需要：硬编码一套值只能贴合「调它时用的那台机器」。
 * 一台 384 核的机器 CPU 打到 85% 几乎不可能，而 4 核小 VPS 编译时就会超过；
 * 8 GB 内存的机器内存波动大，和大内存服务器用同一个 85% 会频繁误报。
 *
 * 规则方向：
 *   - 核越多，同样的百分比越不常见 → 阈值越低
 *   - 内存越小，波动越大 → 阈值越高
 *   - 磁盘、网络重传这类与规模无关的指标保持通用值
 *
 * 无 GPU 时仍然保留 gpu.* 的配置（只是不采集），这样以后装上显卡不用改配置。
 *
 * 这套值只是「初值」。基线采集满 24 小时后，看板会给出基于实测的推荐值，
 * 由用户确认后覆盖。
 */

/** CPU 使用率阈值：核数越多，阈值越低。 */
function cpuThresholds(ncpu) {
  if (ncpu <= 4) return { warn: 90, crit: 98 }
  if (ncpu <= 16) return { warn: 85, crit: 95 }
  if (ncpu <= 64) return { warn: 80, crit: 92 }
  return { warn: 70, crit: 90 }
}

/** 内存使用率阈值：内存越小，波动越大，阈值越高。 */
function memThresholds(totalBytes) {
  const gb = totalBytes / 2 ** 30
  if (gb <= 8) return { warn: 90, crit: 96 }
  if (gb <= 32) return { warn: 85, crit: 95 }
  return { warn: 80, crit: 92 }
}

/**
 * 生成初始阈值。
 *
 * @param {object} spec
 * @param {number} spec.ncpu 核数
 * @param {number} [spec.memTotalBytes] 内存总量
 * @param {boolean} [spec.hasGpu] 是否有 NVIDIA GPU
 * @returns {object} 与 DEFAULT_THRESHOLDS 同结构的阈值表
 */
export function adaptiveThresholds(spec = {}) {
  const ncpu = Math.max(1, Number(spec.ncpu) || 1)
  const memTotal = Number(spec.memTotalBytes) || 0
  const hasGpu = Boolean(spec.hasGpu)

  const cpu = cpuThresholds(ncpu)
  const mem = memTotal > 0 ? memThresholds(memTotal) : { warn: 85, crit: 95 }

  return {
    // 与机器规模相关
    'cpu.util': cpu,
    'mem.used_pct': mem,

    // 与规模无关，保持通用值
    'cpu.iowait': { warn: 10, crit: 25 },
    'cpu.steal': { warn: 3, crit: 10 },
    'load.per_core': { warn: 1.0, crit: 2.0 },
    'mem.psi_some': { warn: 10, crit: 25 },
    'io.psi_some': { warn: 10, crit: 25 },
    'swap.used_pct': { warn: 25, crit: 60 },
    'net.retrans_pct': { warn: 0.5, crit: 2.0 },
    'disk.used_pct': { warn: 85, crit: 92 },
    'disk.inode_pct': { warn: 85, crit: 92 },
    'disk.io_util': { warn: 80, crit: 95 },
    'disk.io_await': { warn: 20, crit: 100 },

    // GPU：无卡也保留配置，只是不采集，以后加卡不用改配置
    // 显存 97/99 是因为推理服务常驻 95% 属于健康负载
    'gpu.mem_pct': { warn: 97, crit: 99 },
    'gpu.util': { warn: 95, crit: 100 },
    'gpu.temp': { warn: 80, crit: 88 },
    'gpu.power_pct': { warn: 95, crit: 100 },

    // RAID 健康：与机器规模无关，没有控制器时这些键不起作用。
    // for_samples 1：坏盘是离散事件，等 5 个样本没有意义
    // hysteresis_pct 0：0/1 指标上的百分比滞回永远不成立，不设 0 告警不会恢复
    'raid.vd_degraded': { warn: 1, crit: 1, for_samples: 1, hysteresis_pct: 0, notify_recovery: true },
    'raid.pd_failed': { warn: 1, crit: 1, for_samples: 1, hysteresis_pct: 0, notify_recovery: true },
    'raid.rebuild_active': { warn: 1, crit: null, for_samples: 1, hysteresis_pct: 0, notify_recovery: true },
    'raid.temp': { warn: 60, crit: 75, notify_recovery: true },

    // 流量配额：按已用百分比告警；没有配置配额或没有 vnstat 时不产生
    'traffic.quota_pct': { warn: 80, crit: 95 },
  }
}

/** 生成给人看的说明，用于看板提示「这些是初始估算值」。 */
export function describeAdaptive(spec = {}) {
  const ncpu = Math.max(1, Number(spec.ncpu) || 1)
  const gb = (Number(spec.memTotalBytes) || 0) / 2 ** 30
  const cpu = cpuThresholds(ncpu)
  const mem = gb > 0 ? memThresholds(spec.memTotalBytes) : { warn: 85, crit: 95 }
  const parts = [`${ncpu} 核 → CPU ${cpu.warn}/${cpu.crit}%`]
  if (gb > 0) parts.push(`${Math.round(gb)} GiB → 内存 ${mem.warn}/${mem.crit}%`)
  if (!spec.hasGpu) parts.push('无 GPU（配置保留，不采集）')
  return parts.join(' · ')
}

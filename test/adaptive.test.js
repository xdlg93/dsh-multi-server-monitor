/**
 * 自适应初始阈值测试。
 *
 * 核心不变量：核越多 CPU 阈值越低、内存越小阈值越高、
 * 无 GPU 时 gpu.* 配置仍然保留。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { adaptiveThresholds, describeAdaptive } from '../src/adaptive.js'

const GB = 2 ** 30

test('CPU 阈值随核数递减', () => {
  const small = adaptiveThresholds({ ncpu: 2, memTotalBytes: 4 * GB })
  const mid = adaptiveThresholds({ ncpu: 8, memTotalBytes: 16 * GB })
  const big = adaptiveThresholds({ ncpu: 64, memTotalBytes: 128 * GB })
  const huge = adaptiveThresholds({ ncpu: 384, memTotalBytes: 1024 * GB })

  assert.ok(small['cpu.util'].warn > mid['cpu.util'].warn, '2 核阈值应高于 8 核')
  assert.ok(mid['cpu.util'].warn > big['cpu.util'].warn, '8 核应高于 64 核')
  assert.ok(big['cpu.util'].warn > huge['cpu.util'].warn, '64 核应高于 384 核')

  // 具体档位
  assert.deepEqual(small['cpu.util'], { warn: 90, crit: 98 })
  assert.deepEqual(mid['cpu.util'], { warn: 85, crit: 95 })
  assert.deepEqual(huge['cpu.util'], { warn: 70, crit: 90 })
})

test('内存阈值随内存总量递减', () => {
  const tiny = adaptiveThresholds({ ncpu: 2, memTotalBytes: 4 * GB })
  const small = adaptiveThresholds({ ncpu: 2, memTotalBytes: 16 * GB })
  const big = adaptiveThresholds({ ncpu: 2, memTotalBytes: 256 * GB })

  assert.ok(tiny['mem.used_pct'].warn > small['mem.used_pct'].warn, '4G 阈值应高于 16G')
  assert.ok(small['mem.used_pct'].warn > big['mem.used_pct'].warn, '16G 应高于 256G')

  assert.deepEqual(tiny['mem.used_pct'], { warn: 90, crit: 96 })
  assert.deepEqual(big['mem.used_pct'], { warn: 80, crit: 92 })
})

test('无 GPU 时 gpu.* 配置仍然保留', () => {
  const noGpu = adaptiveThresholds({ ncpu: 8, memTotalBytes: 16 * GB, hasGpu: false })
  for (const k of ['gpu.mem_pct', 'gpu.util', 'gpu.temp', 'gpu.power_pct']) {
    assert.ok(noGpu[k], `${k} 应保留配置`)
    assert.equal(typeof noGpu[k].warn, 'number', `${k} 的 warn 应是数字而不是 null`)
  }
})

test('所有阈值都满足 crit >= warn', () => {
  for (const ncpu of [1, 2, 4, 8, 16, 64, 384]) {
    for (const gb of [2, 4, 8, 32, 64, 1024]) {
      for (const hasGpu of [true, false]) {
        const th = adaptiveThresholds({ ncpu, memTotalBytes: gb * GB, hasGpu })
        for (const [k, v] of Object.entries(th)) {
          // crit 为 null 表示「没有严重级别」，只到 warning 为止，
          // 例如 RAID 重建中：它是状态不是程度，不需要分级。
          if (v.crit === null) continue
          assert.ok(v.crit >= v.warn, `${ncpu}核/${gb}G/${hasGpu} 的 ${k}: crit ${v.crit} < warn ${v.warn}`)
        }
      }
    }
  }
})

test('与规模无关的指标保持恒定', () => {
  const a = adaptiveThresholds({ ncpu: 2, memTotalBytes: 4 * GB })
  const b = adaptiveThresholds({ ncpu: 384, memTotalBytes: 1024 * GB })
  for (const k of ['disk.used_pct', 'disk.inode_pct', 'net.retrans_pct', 'swap.used_pct', 'load.per_core']) {
    assert.deepEqual(a[k], b[k], `${k} 不应随规模变化`)
  }
})

test('缺少参数时用安全默认值而不是崩', () => {
  const empty = adaptiveThresholds()
  assert.ok(empty['cpu.util'].warn > 0)
  assert.ok(empty['mem.used_pct'].warn > 0)
  // 内存未知时用通用值
  assert.deepEqual(empty['mem.used_pct'], { warn: 85, crit: 95 })

  const noMem = adaptiveThresholds({ ncpu: 8 })
  assert.deepEqual(noMem['mem.used_pct'], { warn: 85, crit: 95 })
})

test('describeAdaptive 生成可读说明', () => {
  const note = describeAdaptive({ ncpu: 8, memTotalBytes: 16 * GB, hasGpu: true })
  assert.ok(note.includes('8 核'), note)
  assert.ok(note.includes('CPU 85/95'), note)
  assert.ok(note.includes('16 GiB'), note)

  const noGpu = describeAdaptive({ ncpu: 4, memTotalBytes: 8 * GB, hasGpu: false })
  assert.ok(noGpu.includes('无 GPU'), noGpu)
})

test('返回值覆盖 DEFAULT_THRESHOLDS 的全部键', async () => {
  const { DEFAULT_THRESHOLDS } = await import('../src/alert.js')
  const th = adaptiveThresholds({ ncpu: 8, memTotalBytes: 16 * GB })
  for (const k of Object.keys(DEFAULT_THRESHOLDS)) {
    assert.ok(k in th, `缺少 ${k}`)
  }
})

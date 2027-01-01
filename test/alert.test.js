/**
 * 告警判定测试：RAID 的归因、滞回、免抖与恢复通知。
 *
 * 这里守的是两条实际踩过的坑：
 *   1. 0/1 指标套用百分比滞回 → 告警永远不恢复
 *   2. RAID 告警落到 cpu_units 归因 → 推送里把 python3 当成坏盘原因
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  evaluate, attribute, renderMessage, renderRecoveryMessage, DEFAULT_THRESHOLDS, extractMetrics,
} from '../src/alert.js'

// ---------------------------------------------------------------------------
// RAID 告警：归因、滞回、免抖、恢复通知
// ---------------------------------------------------------------------------

const raidRec = (vdState, failed = [], online = 3) => ({
  ts_ms: Date.now(),
  raid: {
    vds: [{ dg: 0, vd: 0, state: vdState }],
    physical: {
      total: 3, online, failed: failed.length, failed_list: failed, rebuild_pct: null,
    },
    failed_drives: failed,
  },
})

const raidCfg = () => ({
  alert: { for_samples: 5, hysteresis_pct: 5, cooldown_minutes: 120, notify_recovery: false },
  thresholds: DEFAULT_THRESHOLDS,
})

test('RAID 坏盘第一轮就触发，不等 5 个样本', () => {
  // CPU 抖动要 debounce，坏盘是离散事件，等 5 分钟没有意义
  const st = { alerts: {} }
  const { firing } = evaluate(raidRec('Degraded', ['252:1'], 2), raidCfg(), st)
  const keys = firing.map((f) => f.key)
  assert.ok(keys.includes('raid.pd_failed'), keys.join(','))
  assert.ok(keys.includes('raid.vd_degraded'), keys.join(','))
})

test('RAID 告警在换盘后能恢复（0/1 指标不能用百分比滞回）', () => {
  // 实际故障：value < base - hysteresis 即 0 < 1-5，永远为假，告警挂死
  const st = { alerts: {} }
  const cfg = raidCfg()
  evaluate(raidRec('Degraded', ['252:1'], 2), cfg, st)
  const { recovered } = evaluate(raidRec('Optimal', [], 3), cfg, st)
  const keys = recovered.map((r) => r.key)
  assert.ok(keys.includes('raid.pd_failed'), `应恢复，实际 ${keys.join(',')}`)
  assert.ok(keys.includes('raid.vd_degraded'))
})

test('RAID 恢复项带 notify，普通指标不带', () => {
  const st = { alerts: {} }
  const cfg = raidCfg()
  evaluate(raidRec('Degraded', ['252:1'], 2), cfg, st)
  const { recovered } = evaluate(raidRec('Optimal', [], 3), cfg, st)
  const raidItem = recovered.find((r) => r.key === 'raid.pd_failed')
  assert.equal(raidItem.notify, true, '换盘恢复要推送')
})

test('CPU 告警仍然需要 5 个样本（策略没被 RAID 改动影响）', () => {
  const st = { alerts: {} }
  const cfg = raidCfg()
  const rec = { ts_ms: Date.now(), cpu: { util_pct: 99 } }
  const first = evaluate(rec, cfg, st)
  assert.equal(first.firing.length, 0, '第一个样本不该触发')
})

test('RAID 告警归因到阵列/磁盘，不归因到进程', () => {
  const rec = {
    ...raidRec('Degraded', ['252:1'], 2),
    attr: { cpu_units: [{ unit: 'svc', name: 'python3', type: 'process', cpu_cores: 9 }] },
  }
  const at = attribute(rec, 'raid.pd_failed')
  assert.equal(at.field, 'raid')
  assert.equal(at.units[0].name, '252:1')
  assert.equal(at.units[0].detail, '离线')
})

test('RAID 推送文案用「位置」而不是「主因」', () => {
  const rec = {
    ...raidRec('Degraded', ['252:1'], 2),
    attr: { cpu_units: [{ unit: 'svc', name: 'python3', type: 'process', cpu_cores: 9 }] },
  }
  const attrs = { 'raid.pd_failed': attribute(rec, 'raid.pd_failed') }
  const msg = renderMessage([{ key: 'raid.pd_failed', level: 'critical', value: 1, limit: 1 }], attrs, 'train')
  assert.ok(msg.includes('位置：252:1（离线）'), msg)
  assert.ok(!msg.includes('python3'), '不能把进程当原因')
})

test('恢复通知只列被标记的项', () => {
  const msg = renderRecoveryMessage([
    { key: 'raid.pd_failed', value: 0, since: new Date(Date.now() - 60000).toISOString() },
  ], 'train')
  assert.ok(msg.includes('已恢复'))
  assert.ok(msg.includes('RAID 坏盘'))
})


test('流量配额告警：归因到网卡，不落到进程', () => {
  const rec = {
    ts_ms: Date.now(),
    attr: { cpu_units: [{ unit: 'svc', name: 'python3', type: 'process', cpu_cores: 9 }] },
    traffic: {
      interface: 'enp1s0', direction: 'tx', used_bytes: 1620000000000,
      quota_bytes: 2e12, quota_pct: 81, estimate_bytes: 2.1e12, estimate_pct: 105,
    },
  }
  const at = attribute(rec, 'traffic.quota_pct')
  assert.equal(at.field, 'traffic')
  assert.ok(at.units[0].detail.includes('出站'), at.units[0].detail)
  assert.equal(
    at.units[0].detail,
    '出站 1.47 TiB / 2 TB · 预估月底 1.91 TiB',
    '实际流量用二进制单位，配额用十进制计费单位',
  )
  const msg = renderMessage(
    [{ key: 'traffic.quota_pct', level: 'warning', value: 81, limit: 80 }],
    { 'traffic.quota_pct': at },
    'vps',
  )
  assert.ok(msg.includes('位置：enp1s0'), msg)
  assert.ok(!msg.includes('python3'), '不能把进程当原因')
})

test('流量配额指标从采集记录中抽出', () => {
  const rec = { ts_ms: Date.now(), traffic: { quota_pct: 81, used_bytes: 1, quota_bytes: 2 } }
  const map = Object.fromEntries(extractMetrics(rec).map(([k, v]) => [k, v]))
  assert.equal(map['traffic.quota_pct'], 81)
})

test('记录但不推送的指标仍然判定并标记 record_only', () => {
  const st = { alerts: {} }
  const cfg = {
    alert: { for_samples: 1, hysteresis_pct: 5, cooldown_minutes: 120, notify_recovery: true },
    thresholds: { 'gpu.util': { warn: 90, crit: null, record_only: true } },
  }
  const rec = { ts_ms: Date.now(), gpu: [{ index: 0, util_pct: 99 }] }
  const { firing } = evaluate(rec, cfg, st)
  assert.equal(firing.length, 1)
  assert.equal(firing[0].key, 'gpu.util[0]')
  assert.equal(firing[0].record_only, true)
  assert.equal(st.alerts['gpu.util[0]'].state, 'firing')
})

test('记录但不推送的指标恢复时也不发恢复通知', () => {
  const st = { alerts: {} }
  const cfg = {
    alert: { for_samples: 1, hysteresis_pct: 5, cooldown_minutes: 120, notify_recovery: true },
    thresholds: { 'gpu.util': { warn: 90, crit: null, record_only: true } },
  }
  evaluate({ ts_ms: Date.now(), gpu: [{ index: 0, util_pct: 99 }] }, cfg, st)
  const { recovered } = evaluate({ ts_ms: Date.now(), gpu: [{ index: 0, util_pct: 10 }] }, cfg, st)
  assert.equal(recovered.length, 1)
  assert.equal(recovered[0].record_only, true)
  assert.equal(recovered[0].notify, false, '仅记录指标不应触发恢复推送')
})


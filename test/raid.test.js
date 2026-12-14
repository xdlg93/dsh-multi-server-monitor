/**
 * RAID 采集与解析测试。
 *
 * 用固定的 storcli 输出做样本：解析逻辑不能依赖一台真的有 RAID 卡的机器，
 * 否则其他用户的机器、CI 都测不到。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { probeRaid, readRaid, raidMetrics } from '../src/raid.js'

/** 假主机：按命令返回固定输出。 */
function fakeHost({ lspci = '', tools = {}, outputs = {} } = {}) {
  return {
    async exec(argv) {
      // readRaid 传的是 ['storcli64', '/c0', 'show', 'all']，
      // 所以要拼成整条命令再匹配，只看最后一项会匹配到 'all'。
      const cmd = argv.join(' ')
      if (cmd.includes('lspci')) return lspci
      for (const [name, path] of Object.entries(tools)) {
        if (cmd.includes(`command -v ${name}`) || cmd.includes(`test -x ${name}`)) return path
      }
      for (const [key, out] of Object.entries(outputs)) {
        if (cmd.includes(key)) return out
      }
      return null
    },
  }
}

test('没有 RAID 控制器时不报告任何东西', async () => {
  const r = await probeRaid(fakeHost({ lspci: '00:00.0 Host bridge: Intel\n01:00.0 VGA: NVIDIA' }))
  assert.equal(r.controller, null)
  assert.equal(r.tool, null)
})

test('检测到 MegaRAID 控制器但没装工具', async () => {
  const r = await probeRaid(fakeHost({
    lspci: '24:00.0 RAID bus controller: Broadcom / LSI MegaRAID SAS-3 3108 [Invader] (rev 02)',
  }))
  assert.ok(r.controller.includes('MegaRAID'), r.controller)
  assert.ok(!r.controller.includes('24:00.0'), '不应把 PCI 地址算进描述')
  assert.equal(r.tool, null, '没装工具时 tool 为 null，界面据此给安装入口')
})

test('检测到控制器和 storcli', async () => {
  const r = await probeRaid(fakeHost({
    lspci: '24:00.0 RAID bus controller: Broadcom / LSI MegaRAID SAS-3 3108',
    tools: { storcli64: '/usr/sbin/storcli64' },
  }))
  assert.equal(r.tool, '/usr/sbin/storcli64')
})

test('没有工具时不执行采集命令', async () => {
  let called = false
  const host = { async exec() { called = true; return null } }
  const r = await readRaid(host, { controller: 'MegaRAID', tool: null })
  assert.equal(r, null)
  assert.equal(called, false, '没有工具就不该执行任何命令')
})

test('解析正常的 RAID 状态', async () => {
  const host = fakeHost({
    outputs: {
      '/c0 show all': [
        'Product Name = AVAGO MegaRAID SAS 9361-8i',
        'Controller Status = Optimal',
        'BBU Status = Optimal',
        'ROC temperature(Degree Celsius) = 45',
      ].join('\n'),
      '/c0/vall show': [
        'DG/VD TYPE  State Access Consist Cache Size',
        '0/0   RAID5 Optl  RW     Yes     NRWBD 28.99 TB',
      ].join('\n'),
      '/c0/eall/sall show': [
        'EID:Slt DID State DG Size Intf Med',
        '252:0     8 Onln   0  3.638 TB SAS  HDD',
        '252:1     9 Onln   0  3.638 TB SAS  HDD',
        '252:2    10 Onln   0  3.638 TB SAS  HDD',
      ].join('\n'),
    },
  })
  const raid = await readRaid(host, { controller: 'MegaRAID', tool: 'storcli64' })
  assert.ok(raid)
  assert.equal(raid.status, 'Optimal')
  assert.equal(raid.bbu, 'Optimal')
  assert.equal(raid.temp_c, 45)
  assert.equal(raid.vds.length, 1)
  assert.equal(raid.vds[0].state, 'Optl')
  assert.equal(raid.physical.total, 3)
  assert.equal(raid.physical.online, 3)
  assert.equal(raid.physical.failed, 0)
})

test('坏盘会被统计出来', async () => {
  const host = fakeHost({
    outputs: {
      '/c0/vall show': 'DG/VD TYPE State\n0/0 RAID5 Degraded',
      '/c0/eall/sall show': [
        '252:0 8 Onln',
        '252:1 9 Failed',
        '252:2 10 Rbld 50%',
      ].join('\n'),
    },
  })
  const raid = await readRaid(host, { tool: 'storcli64' })
  assert.equal(raid.physical.failed, 1)
  assert.equal(raid.physical.rebuild_pct, 50)
})

test('RAID 指标：降级和坏盘立刻是 1', () => {
  const m = raidMetrics({
    vds: [{ vd: 0, state: 'Degraded' }],
    physical: { total: 3, online: 2, failed: 1, rebuild_pct: null },
    temp_c: 45,
  })
  const map = Object.fromEntries(m.map(([k, v]) => [k, v]))
  assert.equal(map['raid.vd_degraded'], 1)
  assert.equal(map['raid.pd_failed'], 1)
  assert.equal(map['raid.temp'], 45)
  assert.equal(map['raid.rebuild_active'], undefined, '没在重建就不给这个指标')
})

test('健康状态下所有 RAID 指标为 0', () => {
  const m = raidMetrics({
    vds: [{ vd: 0, state: 'Optimal' }],
    physical: { total: 3, online: 3, failed: 0, rebuild_pct: null },
  })
  const map = Object.fromEntries(m.map(([k, v]) => [k, v]))
  assert.equal(map['raid.vd_degraded'], 0)
  assert.equal(map['raid.pd_failed'], 0)
})

test('没有 RAID 数据时返回空数组', () => {
  assert.deepEqual(raidMetrics(null), [])
  assert.deepEqual(raidMetrics(undefined), [])
})

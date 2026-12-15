/**
 * RAID 采集与解析测试。
 *
 * 用固定的 storcli 输出做样本：解析逻辑不能依赖一台真的有 RAID 卡的机器，
 * 否则其他用户的机器、CI 都测不到。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  probeRaid, readRaid, readRaidStateFile, raidMetrics,
  parseMdstat, mdadmToRaid,
} from '../src/raid.js'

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
  assert.equal(raid.vds[0].state, 'Optimal', 'Optl 归一化为 Optimal')
  assert.equal(raid.vds[0].state_raw, 'Optl')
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

test('读不到控制器数据时不能判为健康', async () => {
  // 实际故障：storcli 无法创建 /dev/megaraid_sas_ioctl_node 时
  // 输出 "Number of Controllers = 0"，解析结果 vds 为空、physical 全 0，
  // 看板却显示绿色「正常」。
  const host = fakeHost({
    outputs: {
      'show all': 'Number of Controllers = 0\n',
      '/c0/vall show': 'Status = Failure\nDescription = Controller 0 not found\n',
      '/c0/eall/sall show': 'Status = Failure\n',
    },
  })
  const raid = await readRaid(host, { controller: 'MegaRAID', tool: 'storcli64' })
  // readRaid 会返回对象（命令有输出），但内容为空
  assert.ok(raid)
  assert.deepEqual(raid.vds, [])
  assert.equal(raid.physical.total, 0)
  // 指标层不能因为「没有坏盘」就认为健康
  const m = raidMetrics(raid)
  const map = Object.fromEntries(m.map(([k, v]) => [k, v]))
  assert.equal(map['raid.pd_failed'], 0)
})

test('从 root 状态文件读取 RAID（普通用户路径）', async () => {
  const now = Date.now()
  const files = {
    '/run/dsh-raid/at': String(now - 5000),
    '/run/dsh-raid/c0': [
      'Product Name = Asustek PIKE 3108-8i',
      'Controller Status = Optimal',
      'BBU Status = Optimal',
      'ROC temperature(Degree Celsius) = 52',
    ].join('\n'),
    '/run/dsh-raid/vall': 'DG/VD TYPE State\n0/0 RAID5 Optl',
    '/run/dsh-raid/eall': [
      '252:0 8 Onln',
      '252:1 9 Onln',
      '252:2 10 Onln',
    ].join('\n'),
  }
  const host = { async read(p) { return files[p] ?? null } }
  const got = await readRaidStateFile(host)
  assert.ok(got, '应该读到数据')
  assert.equal(got.raid.controller, 'Asustek PIKE 3108-8i')
  assert.equal(got.raid.temp_c, 52)
  assert.equal(got.raid.vds.length, 1)
  assert.equal(got.raid.physical.total, 3)
})

test('状态文件过期时不再采信', async () => {
  const files = {
    '/run/dsh-raid/at': String(Date.now() - 60 * 60 * 1000),   // 1 小时前
    '/run/dsh-raid/c0': 'Product Name = Asustek PIKE 3108-8i\nController Status = Optimal',
    '/run/dsh-raid/vall': 'DG/VD TYPE State\n0/0 RAID5 Optl',
  }
  const host = { async read(p) { return files[p] ?? null } }
  assert.equal(await readRaidStateFile(host), null, '超过 10 分钟就当作无数据')
})

test('没有状态文件时返回 null，不报错', async () => {
  const host = { async read() { return null } }
  assert.equal(await readRaidStateFile(host), null)
})

test('状态文件里只有 "Controller not found" 时视为无数据', async () => {
  const files = {
    '/run/dsh-raid/at': String(Date.now() - 1000),
    '/run/dsh-raid/c0': 'Controller = 0\nStatus = Failure\nDescription = Controller 0 not found',
    '/run/dsh-raid/vall': 'Status = Failure',
  }
  const host = { async read(p) { return files[p] ?? null } }
  assert.equal(await readRaidStateFile(host), null, '没认出控制器就是没数据')
})

test('007.0813 版本用 Model 而不是 Product Name', async () => {
  // 实际输出：这个 storcli 版本的 /c0 show all 里没有 "Product Name"，
  // 控制器型号写在 "Model = Asustek PIKE 3108-8i"。
  const host = fakeHost({
    outputs: {
      'show all': 'Controller = 0\nModel = Asustek PIKE 3108-8i\nController Status = Optimal\n',
      '/c0/vall show': 'DG/VD TYPE  State Access\n0/0   RAID5 Optl  RW\n',
      '/c0/eall/sall show': '252:0     0 Onln   0 14.551 TB SATA HDD\n',
    },
  })
  const raid = await readRaid(host, { tool: 'storcli64' })
  assert.equal(raid.controller, 'Asustek PIKE 3108-8i')
})

test('虚拟盘容量从行尾取，不按固定列', async () => {
  const host = fakeHost({
    outputs: {
      'show all': 'Controller Status = Optimal\n',
      '/c0/vall show': '0/0   RAID5 Optl  RW     Yes     RWTD  -   ON  29.104 TB\n',
      '/c0/eall/sall show': '252:0 0 Onln 0 14.551 TB SATA HDD\n',
    },
  })
  const raid = await readRaid(host, { tool: 'storcli64' })
  assert.equal(raid.vds[0].state, 'Optimal')
  assert.equal(raid.vds[0].size, '29.104 TB')
  assert.equal(raid.vds[0].access, undefined, 'RW 是访问模式，不是容量')
})

test('表格里的缩写 Optl 不能判成降级', async () => {
  // 实际故障：storcli 在表格里打 "Optl"，代码拿它和 "Optimal" 比，
  // 健康的阵列被报成 raid.vd_degraded = 1，会直接触发 critical 告警。
  const host = fakeHost({
    outputs: {
      'show all': 'Controller Status = Optimal\nModel = Asustek PIKE 3108-8i\n',
      '/c0/vall show': '0/0   RAID5 Optl  RW     Yes     RWTD  -   ON  29.104 TB\n',
      '/c0/eall/sall show': '252:0 0 Onln 0 14.551 TB SATA HDD\n',
    },
  })
  const raid = await readRaid(host, { tool: 'storcli64' })
  assert.equal(raid.vds[0].state, 'Optimal', 'Optl 应归一化为 Optimal')
  assert.equal(raid.vds[0].state_raw, 'Optl', '原始缩写保留供展示')
  const map = Object.fromEntries(raidMetrics(raid).map(([k, v]) => [k, v]))
  assert.equal(map['raid.vd_degraded'], 0, '健康阵列不能报降级')
})

test('Dgrd 归一化后仍然是降级', async () => {
  const host = fakeHost({
    outputs: {
      'show all': 'Controller Status = Degraded\n',
      '/c0/vall show': '0/0   RAID5 Dgrd  RW     Yes     RWTD  -   ON  29.104 TB\n',
      '/c0/eall/sall show': '252:0 0 Onln 0 14.551 TB\n',
    },
  })
  const raid = await readRaid(host, { tool: 'storcli64' })
  assert.equal(raid.vds[0].state, 'Degraded')
  const map = Object.fromEntries(raidMetrics(raid).map(([k, v]) => [k, v]))
  assert.equal(map['raid.vd_degraded'], 1, 'Dgrd 必须告警')
})

test('没有电池时 bbu_state 为 absent，不算异常', async () => {
  // 实际输出：这台机器的卡没有 BBU，"BBU Status = NA"。
  // 直接把 NA 显示给用户没意义，也会被当成异常染成橙色。
  const host = fakeHost({
    outputs: {
      'show all': 'Model = Asustek PIKE 3108-8i\nController Status = Optimal\nBBU Status = NA\n',
      '/c0/vall show': '0/0 RAID5 Optl RW Yes RWTD - ON 29.104 TB\n',
      '/c0/eall/sall show': '252:0 0 Onln 0 14.551 TB\n',
    },
  })
  const raid = await readRaid(host, { tool: 'storcli64' })
  assert.equal(raid.bbu_state, 'absent')
})

test('电池正常与故障分别归一化', async () => {
  for (const [raw, want] of [['Optimal', 'ok'], ['Failed', 'problem'], ['Absent', 'absent']]) {
    const host = fakeHost({
      outputs: {
        'show all': `Model = X\nController Status = Optimal\nBBU Status = ${raw}\n`,
        '/c0/vall show': '0/0 RAID5 Optl RW Yes RWTD - ON 1 TB\n',
        '/c0/eall/sall show': '252:0 0 Onln 0 1 TB\n',
      },
    })
    const raid = await readRaid(host, { tool: 'storcli64' })
    assert.equal(raid.bbu_state, want, `${raw} 应归一为 ${want}`)
  }
})

// ---------------------------------------------------------------------------
// 软件 RAID（mdadm）
// ---------------------------------------------------------------------------

const MDSTAT_SAMPLE = `Personalities : [raid1] [raid6] [raid5] [raid4]
md0 : active raid5 sdb1[0] sdc1[1] sdd1[2]
      29302665856 blocks super 1.2 level 5, 512k chunk, algorithm 2 [3/3] [UUU]

md1 : active raid1 sda1[0]
      976630336 blocks super 1.2 [2/1] [U_]
      [====>................]  recovery = 21.5% (209862144/976630336) finish=90.2min speed=141666K/sec

unused devices: <none>
`

test('解析 mdstat：健康的 raid5', () => {
  const arrays = parseMdstat(MDSTAT_SAMPLE)
  const md0 = arrays.find((a) => a.name === 'md0')
  assert.ok(md0)
  assert.equal(md0.level, 'raid5')
  assert.equal(md0.total, 3)
  assert.equal(md0.active, 3)
  assert.equal(md0.members.length, 3)
  assert.equal(md0.size_blocks, 29302665856)
})

test('解析 mdstat：降级并恢复中的 raid1', () => {
  const md1 = parseMdstat(MDSTAT_SAMPLE).find((a) => a.name === 'md1')
  assert.equal(md1.total, 2)
  assert.equal(md1.active, 1)
  assert.equal(md1.rebuild_pct, 21.5)
})

test('mdadm 转成统一结构：状态与容量', () => {
  const raid = mdadmToRaid(parseMdstat(MDSTAT_SAMPLE))
  assert.equal(raid.kind, 'mdadm')
  assert.equal(raid.controller, 'Linux mdadm')
  assert.equal(raid.vds.length, 2)
  assert.equal(raid.vds[0].state, 'Optimal')
  assert.equal(raid.vds[1].state, 'Rebuild')
  assert.match(raid.vds[0].size, /^30\.\d+ TB$/)
  assert.equal(raid.physical.total, 5)
  assert.equal(raid.physical.online, 4)
  assert.equal(raid.physical.failed, 1)
})

test('mdadm 降级会触发告警指标', () => {
  const raid = mdadmToRaid(parseMdstat(MDSTAT_SAMPLE))
  const map = Object.fromEntries(raidMetrics(raid).map(([k, v]) => [k, v]))
  assert.equal(map['raid.vd_degraded'], 1)
  assert.equal(map['raid.pd_failed'], 1)
  assert.equal(map['raid.rebuild_active'], 1)
})

test('全部健康的 mdadm 不告警', () => {
  const raid = mdadmToRaid(parseMdstat(`md0 : active raid1 sda1[0] sdb1[1]
      976630336 blocks super 1.2 [2/2] [UU]
`))
  const map = Object.fromEntries(raidMetrics(raid).map(([k, v]) => [k, v]))
  assert.equal(map['raid.vd_degraded'], 0)
  assert.equal(map['raid.pd_failed'], 0)
  assert.equal(map['raid.rebuild_active'], undefined)
})

test('没有软件阵列时返回 null', () => {
  assert.equal(parseMdstat('Personalities : \nunused devices: <none>\n').length, 0)
  assert.equal(mdadmToRaid([]), null)
})

test('有 mdadm 但没有硬件 RAID 时，readRaid 返回 mdadm', async () => {
  const files = { '/proc/mdstat': MDSTAT_SAMPLE }
  const host = {
    async read(p) { return files[p] ?? null },
    async exec() { return null },
  }
  const raid = await readRaid(host, { controller: null, tool: null })
  assert.equal(raid.kind, 'mdadm')
  assert.equal(raid.vds.length, 2)
})

test('硬件 RAID 有数据时优先于 mdadm', async () => {
  const files = {
    '/proc/mdstat': MDSTAT_SAMPLE,
    '/run/dsh-raid/at': String(Date.now() - 1000),
    '/run/dsh-raid/c0': 'Model = Asustek PIKE 3108-8i\nController Status = Optimal\n',
    '/run/dsh-raid/vall': '0/0 RAID5 Optl RW Yes RWTD - ON 29.104 TB\n',
    '/run/dsh-raid/eall': '252:0 0 Onln 0 14.551 TB\n',
  }
  const host = { async read(p) { return files[p] ?? null } }
  const raid = await readRaid(host, { controller: 'x', tool: 'storcli64' })
  assert.equal(raid.kind, undefined, '硬件结果没有 kind 字段')
  assert.equal(raid.controller, 'Asustek PIKE 3108-8i')
})

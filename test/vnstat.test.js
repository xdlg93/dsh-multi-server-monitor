/**
 * vnstat 出站流量模块测试。
 *
 * 样本取自真实 vnstat 2.10 输出（Vultr 主机），JSON 结构与文本估算行都按实际
 * 格式写死，避免解析逻辑跟着「当前这台机器」变。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  parseSize, parseVnstatJson, parseVnstatEstimate, parseVnstatOutput,
  summarizeTraffic, vnstatMetrics, validateTrafficConfig,
  normalizeTrafficConfig, probeVnstat, readVnstat, buildVnstatScript,
  formatBytesBinary, formatBytesDecimal,
} from '../src/vnstat.js'

const SAMPLE_JSON = JSON.stringify({
  vnstatversion: '2.10',
  jsonversion: '2',
  interfaces: [{
    name: 'enp1s0',
    alias: '',
    created: { date: { year: 2026, month: 12, day: 24 }, timestamp: 1798086595 },
    updated: {
      date: { year: 2026, month: 12, day: 25 },
      time: { hour: 0, minute: 40 },
      timestamp: 1798130400,
    },
    traffic: {
      total: { rx: 2434675350, tx: 2487643682 },
      month: [{ id: 1, date: { year: 2026, month: 12 }, timestamp: 1796054400, rx: 2434675350, tx: 2487643682 }],
      day: [
        { id: 1, date: { year: 2026, month: 12, day: 24 }, timestamp: 1798041600, rx: 2423730950, tx: 2486446575 },
        { id: 2, date: { year: 2026, month: 12, day: 25 }, timestamp: 1798128000, rx: 1134400, tx: 1197107 },
      ],
      fiveminute: [
        { id: 1, date: { year: 2026, month: 12, day: 25 }, time: { hour: 0, minute: 30 }, timestamp: 1798129800, rx: 1000, tx: 2000 },
        { id: 2, date: { year: 2026, month: 12, day: 25 }, time: { hour: 0, minute: 35 }, timestamp: 1798130100, rx: 76156, tx: 89479 },
      ],
    },
  }],
})

const MONTH_TEXT = `
 enp1s0  /  monthly

        month        rx      |     tx      |    total    |   avg. rate
     ------------------------+-------------+-------------+---------------
       2026-12      2.27 GiB |    2.32 GiB |    4.58 GiB |  898.95 kbit/s
     ------------------------+-------------+-------------+---------------
     estimated     33.45 GiB |   34.18 GiB |   67.63 GiB |
`

const DAY_TEXT = `
 enp1s0  /  daily

          day        rx      |     tx      |    total    |   avg. rate
     ------------------------+-------------+-------------+---------------
     2026-12-24     2.27 GiB |    2.32 GiB |    4.58 GiB |  455.55 kbit/s
     2026-12-25     1.08 MiB |    1.14 MiB |    2.22 MiB |    7.77 kbit/s
     ------------------------+-------------+-------------+---------------
      estimated    38.89 MiB |   41.03 MiB |   79.93 MiB |
`

const COMBINED = `${SAMPLE_JSON}\n@@VNSTAT-M@@\n${MONTH_TEXT}\n@@VNSTAT-D@@\n${DAY_TEXT}`

test('parseSize：十进制与二进制单位', () => {
  assert.equal(parseSize('2TB'), 2e12)
  assert.equal(parseSize('500GB'), 5e11)
  assert.equal(parseSize('2TiB'), 2 * 1024 ** 4)
  assert.equal(parseSize('1 GiB'), 1024 ** 3)
  assert.equal(parseSize('1024 B'), 1024)
  assert.equal(parseSize('bad'), null)
  assert.equal(parseSize(''), null)
})

test('字节格式化：二进制用于 vnstat，十进制用于配额', () => {
  assert.equal(formatBytesBinary(2487643682), '2.32 GiB')
  assert.equal(formatBytesDecimal(2e12), '2 TB')
  assert.equal(formatBytesDecimal(2487643682), '2.49 GB')
})

test('parseVnstatJson：按月/按天/5 分钟与平均速率', () => {
  const d = parseVnstatJson(SAMPLE_JSON)
  assert.equal(d.interface, 'enp1s0')
  assert.equal(d.created_local, '2026-12-24')
  assert.equal(d.updated_local, '2026-12-25 00:40')
  assert.equal(d.months.length, 1)
  assert.equal(d.months[0].month, '2026-12')
  assert.equal(d.days.length, 2)
  assert.equal(d.days[1].date, '2026-12-25')
  assert.equal(d.five.length, 2)
  assert.equal(d.five[1].time, '00:35')
  // 5 分钟速率： (76156+89479)*8/300
  assert.equal(d.five[1].avg_bps, Math.round((76156 + 89479) * 8 / 300))
  // 当月平均速率按数据库跨度（updated - created）算
  assert.equal(
    d.months[0].avg_bps,
    Math.round((2434675350 + 2487643682) * 8 / (1798130400 - 1798086595)),
  )
})

test('parseVnstatEstimate：取最后一行 estimated', () => {
  const m = parseVnstatEstimate(MONTH_TEXT)
  assert.equal(m.tx, parseSize('34.18 GiB'))
  assert.equal(m.rx, parseSize('33.45 GiB'))
  assert.equal(m.total, parseSize('67.63 GiB'))
  const d = parseVnstatEstimate(DAY_TEXT)
  assert.equal(d.tx, parseSize('41.03 MiB'))
  assert.equal(parseVnstatEstimate('no estimate here'), null)
})

test('parseVnstatOutput：三段合并输出', () => {
  const d = parseVnstatOutput(COMBINED)
  assert.equal(d.interface, 'enp1s0')
  assert.equal(d.estimate.month.tx, parseSize('34.18 GiB'))
  assert.equal(d.estimate.day.tx, parseSize('41.03 MiB'))
})

test('summarizeTraffic：2TB 只计 tx', () => {
  const d = parseVnstatOutput(COMBINED)
  const s = summarizeTraffic(d, { quota: '2TB', direction: 'tx' })
  assert.equal(s.used_bytes, 2487643682)
  assert.equal(s.quota_bytes, 2e12)
  assert.equal(s.quota_pct, 0.12)
  assert.equal(s.estimate_bytes, parseSize('34.18 GiB'))
  assert.equal(s.estimate_pct, 1.84)
  assert.equal(s.month_key, '2026-12')
  assert.equal(s.day_date, '2026-12-25')
  assert.equal(s.reset_day, 1)
})

test('summarizeTraffic：方向 rx / total / 无配额', () => {
  const d = parseVnstatOutput(COMBINED)
  const rx = summarizeTraffic(d, { quota: '2TB', direction: 'rx' })
  assert.equal(rx.used_bytes, 2434675350)
  const total = summarizeTraffic(d, { quota: '', direction: 'total' })
  assert.equal(total.used_bytes, 2434675350 + 2487643682)
  assert.equal(total.quota_bytes, null)
  assert.equal(total.quota_pct, null)
})

test('summarizeTraffic：重置日不是 1 时按天累加周期', () => {
  const d = parseVnstatOutput(COMBINED)
  const s = summarizeTraffic(d, { quota: '2TB', direction: 'tx', resetDay: 25 })
  // 12-25 起只有 12-25 这一天落在周期内
  assert.equal(s.cycle_start, '2026-12-25')
  assert.equal(s.used_bytes, 1197107)
  const next = summarizeTraffic(d, { quota: '2TB', direction: 'tx', resetDay: 26 })
  // 12-25 早于重置日 26 → 周期从上月 26 日起，两天都算进去
  assert.equal(next.cycle_start, '2026-11-26')
  assert.equal(next.used_bytes, 2486446575 + 1197107)
})

test('summarizeTraffic：没有数据返回 null', () => {
  assert.equal(summarizeTraffic(null, { quota: '2TB' }), null)
  assert.equal(summarizeTraffic({ months: [], days: [] }, { quota: '2TB' }), null)
})

test('vnstatMetrics：只有配置配额才算百分比，并带上下文', () => {
  const d = parseVnstatOutput(COMBINED)
  const withQuota = summarizeTraffic(d, { quota: '2TB', direction: 'tx' })
  const m = vnstatMetrics(withQuota)
  assert.equal(m.length, 1)
  assert.equal(m[0][0], 'traffic.quota_pct')
  assert.equal(m[0][1], 0.12)
  assert.equal(m[0][2].quota_bytes, 2e12)
  const noQuota = summarizeTraffic(d, { quota: '', direction: 'tx' })
  assert.deepEqual(vnstatMetrics(noQuota), [])
})

test('validateTrafficConfig：合法输入与默认值', () => {
  const ok = validateTrafficConfig({ quota: '2TB', direction: 'tx', resetDay: 1, interface: 'enp1s0' })
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.traffic, { quota: '2TB', direction: 'tx', resetDay: 1, interface: 'enp1s0' })
  const empty = validateTrafficConfig(undefined)
  assert.deepEqual(empty.traffic, normalizeTrafficConfig(null))
  assert.equal(empty.traffic.quota, '')
})

test('validateTrafficConfig：拒绝坏配额、坏方向、越界日期与非法网卡', () => {
  assert.equal(validateTrafficConfig({ quota: 'abc' }).ok, false)
  assert.equal(validateTrafficConfig({ quota: '2TB', direction: 'both' }).ok, false)
  assert.equal(validateTrafficConfig({ quota: '2TB', resetDay: 0 }).ok, false)
  assert.equal(validateTrafficConfig({ quota: '2TB', resetDay: 30 }).ok, true)
  assert.equal(validateTrafficConfig({ quota: '2TB', resetDay: 31 }).ok, false)
  assert.equal(validateTrafficConfig({ quota: '2TB', interface: 'eth0; rm -rf /' }).ok, false)
})

test('buildVnstatScript：接口名做白名单校验', () => {
  const good = buildVnstatScript('enp1s0')
  assert.ok(good.includes("IFACE='enp1s0'"))
  assert.ok(good.includes('@@VNSTAT-M@@'))
  const bad = buildVnstatScript("eth0'; rm -rf /")
  assert.ok(!bad.includes('rm -rf'))
  assert.ok(bad.includes("IFACE=''"))
})

test('probeVnstat：识别可用与不可用', async () => {
  const yes = await probeVnstat({
    exec: async () => 'YES\nvnStat 2.10 by Teemu Toivola\nAvailable interfaces: enp1s0\nenp1s0\n',
  })
  assert.equal(yes.available, true)
  assert.equal(yes.version, '2.10')
  assert.deepEqual(yes.interfaces, ['enp1s0'])
  assert.equal(yes.default_interface, 'enp1s0')

  const no = await probeVnstat({ exec: async () => 'NO\n' })
  assert.equal(no.available, false)
  assert.deepEqual(no.interfaces, [])
})

test('readVnstat：执行命令并解析合并输出', async () => {
  let argvSeen = null
  const host = {
    async exec(argv) { argvSeen = argv; return COMBINED },
  }
  const d = await readVnstat(host, { interface: 'enp1s0' })
  assert.equal(argvSeen[0], 'sh')
  assert.equal(d.interface, 'enp1s0')
  assert.equal(d.estimate.month.tx, parseSize('34.18 GiB'))
})

test('readVnstat：命令失败或无输出返回 null', async () => {
  assert.equal(await readVnstat({ exec: async () => null }), null)
  assert.equal(await readVnstat({ exec: async () => 'garbage' }), null)
})


test('summarizeTraffic：重置日 30 遇到 2 月取月末', () => {
  const data = {
    interface: 'eth0',
    months: [{ month: '2026-02', timestamp: 0, rx: 0, tx: 100 }],
    days: [
      { date: '2026-01-30', rx: 0, tx: 100 },
      { date: '2026-02-27', rx: 0, tx: 200 },
    ],
    estimate: { month: null, day: null },
  }
  const before = summarizeTraffic(data, { quota: '', direction: 'tx', resetDay: 30 })
  // 2-27 早于 2 月的“30 号”（钳到 2-28），周期从 1-30 起算
  assert.equal(before.cycle_start, '2026-01-30')
  assert.equal(before.used_bytes, 100 + 200)
  const atEnd = summarizeTraffic({ ...data, days: [{ ...data.days[1], date: '2026-02-28', tx: 400 }] }, { quota: '', direction: 'tx', resetDay: 30 })
  assert.equal(atEnd.cycle_start, '2026-02-28')
  assert.equal(atEnd.used_bytes, 400)
})

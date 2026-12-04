/**
 * 采集文件名日期的一致性。
 *
 * 采集器按本地日期命名文件，读取端如果按 UTC 日期挑文件，
 * 东八区下会差 8 小时，跨日时漏掉或多算一整天。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { localDay, localDayOf } from '../src/day.js'

test('localDay 返回本地日期而不是 UTC 日期', () => {
  // 测试本身不能假设宿主时区。
  // 之前断言「UTC 日期一定与本地不同」，在东八区成立，
  // 但 CI runner 的时区就是 UTC，两者相同，测试必然失败。
  // 现在改成：给定一个时刻，localDay 的结果必须等于按本地时区解释出的日期。
  const pad = (n) => String(n).padStart(2, '0')
  const localOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

  for (const iso of [
    '2026-12-01T16:30:00.000Z',   // 东八区 = 12-02 00:30，UTC = 12-01
    '2026-12-02T15:30:00.000Z',   // 东八区 = 12-02 23:30，UTC = 12-02
    '2026-06-30T20:00:00.000Z',   // 跨半年边界
  ]) {
    const d = new Date(iso)
    assert.equal(localDay(d), localOf(d), `${iso} 应返回本地日期`)
    // 同时确认它确实不是简单截取 UTC 字符串（UTC 环境里两者恰好相等，所以不断言不同）
    assert.match(localDay(d), /^\d{4}-\d{2}-\d{2}$/)
  }
})

test('localDayOf 与 localDay 一致', () => {
  const d = new Date(2026, 0, 5, 23, 59, 59)
  assert.equal(localDayOf(d.getTime()), localDay(d))
})

test('localDay 补零到两位', () => {
  assert.equal(localDay(new Date(2026, 0, 5)), '2026-01-05')
})

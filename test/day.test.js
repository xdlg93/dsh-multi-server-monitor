/**
 * 采集文件名日期的一致性。
 *
 * 采集器按本地日期命名文件，读取端如果按 UTC 日期挑文件，
 * 东八区下会差 8 小时，跨日时漏掉或多算一整天。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { localDay, localDayOf } from '../src/day.js'

test('localDay 用本地日期而不是 UTC', () => {
  // 2026-12-02T23:30+08:00 在 UTC 下已是 12-02 15:30，日期相同；
  // 关键用例是本地 00:30，UTC 还停在前一天。
  const d = new Date(2026, 11, 2, 0, 30, 0)
  assert.equal(localDay(d), '2026-12-02')
  const utc = d.toISOString().slice(0, 10)
  assert.notEqual(utc, localDay(d), '这个时刻的 UTC 日期应当与本地不同，才说明测试有效')
})

test('localDayOf 与 localDay 一致', () => {
  const d = new Date(2026, 0, 5, 23, 59, 59)
  assert.equal(localDayOf(d.getTime()), localDay(d))
})

test('localDay 补零到两位', () => {
  assert.equal(localDay(new Date(2026, 0, 5)), '2026-01-05')
})

/**
 * 市场索引的顺序测试。
 *
 * 实际故障：索引按字符串降序排版本，把 0.1.10 排在 0.1.9 后面。
 * 客户端取第一条当最新版，于是装到旧版本——修复已经发布但没人拿到。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { compareSemverDesc } from '../scripts/semver.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

test('SemVer 降序比较：0.1.10 在 0.1.9 之前', () => {
  const list = ['0.1.9', '0.1.10', '0.1.8', '0.2.0', '0.1.11']
  assert.deepEqual([...list].sort(compareSemverDesc), ['0.2.0', '0.1.11', '0.1.10', '0.1.9', '0.1.8'])
})

test('SemVer 降序比较：相同版本返回 0', () => {
  assert.equal(compareSemverDesc('0.1.9', '0.1.9'), 0)
})

test('docs/index.json 的版本按 SemVer 降序排列', async () => {
  const index = JSON.parse(await readFile(join(root, 'docs/index.json'), 'utf8'))
  const versions = index.plugins[0].versions.map((v) => v.version)
  assert.ok(versions.length > 1, '索引里应有多个版本')
  for (let i = 1; i < versions.length; i += 1) {
    assert.ok(
      compareSemverDesc(versions[i - 1], versions[i]) < 0,
      `${versions[i - 1]} 应排在 ${versions[i]} 之前（SemVer 降序）`,
    )
  }
})

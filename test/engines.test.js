/**
 * engines.dsh 声明测试。
 *
 * 插件本身不依赖 semver，测试从 DSH 安装目录借一份，用和 DSH 完全相同的
 * 判定方式（semver.satisfies + includePrerelease）验证声明范围。
 *
 * 为什么要这条测试：声明范围一旦落后于实际运行的 DSH，插件会被判「不兼容」
 * 而拒绝加载，但代码本身没有任何问题——只是声明没跟上。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const HARNESS = process.env.DSH_HARNESS_ROOT || '/mnt/sda/xdl/DSH/deepseek-harness'

/** 从 DSH 安装目录借 semver；找不到就跳过，不让 CI 因环境缺件变红。 */
function loadSemver() {
  const candidates = [
    join(root, 'node_modules', 'semver'),
    join(HARNESS, 'node_modules', 'semver'),
  ]
  for (const dir of candidates) {
    if (!existsSync(join(dir, 'package.json'))) continue
    try {
      return createRequire(join(dir, 'package.json'))(dir)
    } catch {
      // 换下一个
    }
  }
  return null
}

/** 读当前安装的 DSH 版本。 */
async function runtimeVersion() {
  try {
    const pkg = JSON.parse(await readFile(join(HARNESS, 'package.json'), 'utf8'))
    return typeof pkg.version === 'string' ? pkg.version : null
  } catch {
    return null
  }
}

const semver = loadSemver()

test('engines.dsh 是一个合法的 SemVer 范围', async () => {
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const range = manifest.engines?.dsh
  assert.equal(typeof range, 'string', 'engines.dsh 必须是字符串')
  if (!semver) {
    console.log('跳过：找不到 semver')
    return
  }
  assert.notEqual(semver.validRange(range), null, `engines.dsh 不是合法范围：${range}`)
})

test('声明覆盖 0.2.1-rc.1 到 0.5.0 之前的所有版本', async () => {
  if (!semver) {
    console.log('跳过：找不到 semver')
    return
  }
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const range = manifest.engines.dsh
  // DSH 自己就是这么判的：includePrerelease 打开
  const ok = (v) => semver.satisfies(v, range, { includePrerelease: true })

  for (const v of ['0.2.1-rc.1', '0.2.1-rc.5', '0.2.1', '0.2.2-rc.1', '0.2.3-alpha.2', '0.2.9', '0.3.0-rc.1', '0.3.5', '0.4.0-alpha.1', '0.4.9']) {
    assert.equal(ok(v), true, `${v} 应被声明覆盖`)
  }
  for (const v of ['0.2.1-rc.0', '0.2.1-alpha.5', '0.2.0', '0.1.9', '0.5.0']) {
    assert.equal(ok(v), false, `${v} 不应被声明覆盖`)
  }
})

test('当前安装的 DSH 版本满足声明（否则插件会被拒绝加载）', async () => {
  if (!semver) {
    console.log('跳过：找不到 semver')
    return
  }
  const version = await runtimeVersion()
  if (!version) {
    console.log('跳过：读不到 DSH 版本')
    return
  }
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  assert.equal(
    semver.satisfies(version, manifest.engines.dsh, { includePrerelease: true }),
    true,
    `当前 DSH ${version} 不在 engines.dsh (${manifest.engines.dsh}) 内，插件会被判不兼容`,
  )
})

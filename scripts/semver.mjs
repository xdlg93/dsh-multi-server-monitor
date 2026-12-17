/**
 * 版本号比较。
 *
 * 单独一个模块是因为 publish-market-index.mjs 是顶层直接执行的脚本，
 * 测试里 import 它会连带重写 docs/index.json。
 */

/**
 * 按 SemVer 降序比较两个版本号。
 *
 * 逐段转数字比较，不能用字符串比较：字符串下 "0.1.10" < "0.1.9"，
 * 两位数段一出现就会把新版本排到旧版本后面，客户端取第一条当最新版就装错了。
 * 非数字段（如 -rc.1）按 0 处理，保持稳定顺序。
 */
export function compareSemverDesc(left, right) {
  const parse = (v) => String(v ?? '').split(/[.+-]/).map((x) => {
    const n = Number(x)
    return Number.isFinite(n) ? n : 0
  })
  const a = parse(left)
  const b = parse(right)
  const len = Math.max(a.length, b.length)
  for (let i = 0; i < len; i += 1) {
    const x = a[i] ?? 0
    const y = b[i] ?? 0
    if (x !== y) return y - x
  }
  return 0
}

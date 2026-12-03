// 静态检查：编辑/添加按钮、GPU 卡、文案键、JSX 结构
// 看板的静态检查：关键交互存在、文案键在中英文里都齐全。
//
// 这一层补的是单测覆盖不到的东西：client.js 只能在浏览器里跑，
// 而「点了没反应」「界面显示原始 key」这类问题靠肉眼才能发现。
// 文案键检查来自真实故障：英文块漏了 overview，界面上直接显示了键名。
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'client.js'), 'utf8')
const checks = [
  ['编辑时点添加会打开表单', /onAdd: \(\) => \{ setEditing\(null\); setShowForm\(true\) \}/.test(src)],
  ['总览行有编辑按钮', /onEdit: \(host\) => \{ setEditing\(host\); setShowForm\(true\) \}/.test(src)],
  ['表单接受 editing', /function HostForm\(\{ onClose, onAdded, onSaved, editing, t \}\)/.test(src)],
  ['保存走 /hosts/update', /post\(isEdit \? '\/hosts\/update' : '\/hosts\/add'\)/.test(src)],
  ['概览有 GPU 卡（标题只写 GPU）', /label: t\('gpu'\),\n\s+value: gpus\.length/.test(src)],
  ['概览不再有网络卡', !/label: t\('net'\)/.test(src)],
  ['切换器按钮内容不换行', /whiteSpace: 'nowrap', flexWrap: 'nowrap'/.test(src)],
  ['无 GPU 显示 —', /gpus\.length \? fmt\(gpuUtilAvg, 0\) : '—'/.test(src)],
  ['GPU 概览按全部卡合计', /gpuUtilAvg = gpus\.length[\s\S]{0,80}\/ gpus\.length/.test(src)],
  ['内存卡显示总量', /t\('memTotal'\)/.test(src)],
  ['内存卡不再标 RSS 口径', !/\+ ` · \$\{memSource\}`/.test(src)],
  ['逐卡 GPU 用中文 util', /t\('util'\)/.test(src)],
  ['总览表有 GPU 列', /t\('mem'\)\),\n/.test(src) && /h\('th', \{ style: \{ \.\.\.S\.th, textAlign: 'right' \} \}, 'GPU'\)/.test(src)],
]
let bad = 0
for (const [name, ok] of checks) { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); if (!ok) bad += 1 }

// 文案键完整性
const zh = src.slice(src.indexOf('    const zh = {'), src.indexOf('    const en = {'))
const en = src.slice(src.indexOf('    const en = {'), src.indexOf('\n    const ', src.indexOf('    const en = {')))
const keys = (b) => [...b.matchAll(/^\s{6}([A-Za-z0-9_]+):/gm)].map((m) => m[1])
const zhK = keys(zh), enK = keys(en)
const used = new Set([...src.matchAll(/\bt\('([A-Za-z0-9_]+)'/g)].map((m) => m[1]))
const missZh = [...used].filter((k) => !zhK.includes(k))
const missEn = zhK.filter((k) => !enK.includes(k))
console.log(`${missZh.length + missEn.length ? 'FAIL' : 'PASS'}  文案键完整（缺失 zh=${JSON.stringify(missZh)} en=${JSON.stringify(missEn)}）`)
process.exit(bad + missZh.length + missEn.length ? 1 : 0)

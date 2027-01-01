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
  ['编辑时点添加会打开表单', /onAdd: \(\) => \{ setEditing\(null\); setShowForm\(true\)/.test(src)],
  ['总览行有编辑按钮', /onEdit: \(host\) => \{ setEditing\(host\); setShowForm\(true\) \}/.test(src)],
  ['表单接受 editing', /function HostForm\(\{ onClose, onAdded, onSaved, editing, t \}\)/.test(src)],
  ['保存走 /hosts/update', /post\(isEdit \? '\/hosts\/update' : '\/hosts\/add'\)/.test(src)],
  ['概览有 GPU 卡（标题只写 GPU）', /label: t\('gpu'\),\n\s+value: gpus\.length/.test(src)],
  ['概览不再有网络卡', !/label: t\('net'\)/.test(src)],
  ['切换器按钮内容不换行', /whiteSpace: 'nowrap', flexWrap: 'nowrap'/.test(src)],
  ['无 GPU 显示 —', /gpus\.length \? fmt\(gpuUtilAvg, 0\) : '—'/.test(src)],
  ['GPU 概览按全部卡合计', /gpuUtilAvg = gpus\.length[\s\S]{0,80}\/ gpus\.length/.test(src)],
  ['内存卡显示总量', /t\('memTotal'\)/.test(src)],
  ['内存卡用 MemAvailable 口径', /value: fmt\(mem\.used_pct, 1\)/.test(src)],
  ['TOP 表写明占整机', /t\('ofHost'\)/.test(src)],
  ['取消按钮在保存之后', /t\('save'\)\),\s*\/\/[^\n]*\n\s*h\('button', \{ style: S\.btn, onClick: onClose \}/.test(src)],
  ['操作列居中', /textAlign: 'center', width: '120px'/.test(src)],
  ['状态圆点不被压扁', /minWidth: '8px', minHeight: '8px'/.test(src)],
  // 最后采集单元格：td 带 nowrap，下一行才渲染 age
  ['最后采集不换行', /textAlign: 'right', whiteSpace: 'nowrap' \}[\s\S]{0,80}age === null/.test(src)],
  ['Swap 标签不带「使用率」', /swapLabel: 'Swap',/.test(src)],
  ['inode 标签不带「使用率」', /inode \{inode\}%/.test(src)],
  ['编辑表单回填连接参数', /editing\.ssh\?\.host/.test(src)],
  ['表头不换行', /whiteSpace: 'nowrap',\s*\n\s*\},\s*\n\s*td:/.test(src) || /th: \{[\s\S]{0,200}whiteSpace: 'nowrap'/.test(src)],
  ['删除需二次确认', /function RemoveConfirm/.test(src) && /setPendingRemove/.test(src)],
  ['删除确认说明会删数据', /hostRemoveDetail/.test(src)],
  // 只看实际调用，注释里提到 window.confirm 不算
  ['删除不再用 window.confirm', !/window\.confirm\s*\(/.test(src)],
  ['更新时间按本地时区换算', /fmtLocalTime\(rec\.ts_ms\)/.test(src) && /function fmtLocalTime/.test(src)],
  ['告警事件时间按本地时区显示', /fmtLocalTime\(Date\.parse\(p\.at\)\)/.test(src)],
  ['趋势图跨稀疏空桶连线', /buildPath\(series\.avg, xOf, yOf, data\.timestamps, data\.gap_ms\)/.test(src) && /gapMs/.test(src)],
  ['趋势时间范围按主机独立保存', /rangeByHost/.test(src) && /changeRange/.test(src)],
  ['趋势时间范围持久化到 localStorage', /TREND_RANGE_KEY/.test(src) && /localStorage\.getItem\(TREND_RANGE_KEY\)/.test(src)],
  ['实时概览使用折叠卡片', /h\(CollapsiblePanel, \{ id: 'overview'/.test(src)],
  ['历史趋势使用折叠卡片', /id: 'trend',\n\s+title: t\('trend'\)/.test(src)],
  ['趋势范围按钮不占折叠标题栏', /id: 'trend',[\s\S]{0,120}justifyContent: 'flex-end'/.test(src)],
  ['RAID 健康使用折叠卡片', /id: 'raid',\n\s+title: t\('raidTitle'\)/.test(src)],
  ['更新时间不再截 UTC 字符串', !/String\(rec\.ts \|\| ''\)\.replace\('T'/.test(src)],
  ['collecting 状态始终有重新采集按钮', /h\('div', \{ style: \{ display: 'flex', gap: '8px', marginTop: '4px'[\s\S]{0,80}restartBtn/.test(src)],
  ['重新采集需二次确认', /confirmRestart\s*\n?\s*\?/.test(src) && /setConfirmRestart\(true\)/.test(src)],
  ['重新采集提示会丢进度', /baselineRestartWarn/.test(src)],
  ['基线推荐表不换行', /whiteSpace: 'nowrap', width: '72px'/.test(src)],
  ['基线指标列不换行', src.includes("whiteSpace: 'nowrap' } },\n              v.label")],
  ['应用按钮不换行', /padding: '1px 8px', fontSize: '11px', whiteSpace: 'nowrap'/.test(src)],
  ['基线按主机请求', /API \+ '\/baseline' \+ q/.test(src)],
  ['基线路由带 host', /API \+ path \+ q/.test(src)],
  ['阈值编辑按主机', /API}\/thresholds` \+ q/.test(src)],
  ['选中主机有实心底色', /background: active \? 'var\(--dsw-alias-bg-inverse/.test(src)],
  ['选中态带 aria-pressed', /'aria-pressed': active \? 'true' : 'false'/.test(src)],
  ['SSH 标签与主机名同基线', src.includes("fontSize: '11px', lineHeight: 1, padding: '1px 5px'")],
  ['添加主机与主机项分隔', /width: '1px', height: '20px'/.test(src)],
  ['行高亮不用固定浅色', !/host\.name === current \? 'var\(--dsw-alias-bg-subtle, #f8fafc\)'/.test(src)],
  ['折叠按钮用 CSS 圆点', src.includes("width: '7px', height: '7px'") && !src.includes("'● ' + t('collapse')")],
  ['告警策略使用折叠卡片', /id: 'policy'/.test(src)],
  ['阈值设置支持记录但不推送', /recordOnly/.test(src) && /record_only/.test(src)],
  ['阈值草稿有未保存保护', /dirtyRef\.current/.test(src) && /lastServerRef/.test(src)],
  ['主机表单不提供采集方式切换', !/collectMode/.test(src) && !/hostCollectMode/.test(src)],
  ['主机表单保留远端缓存目录设置', /spoolDir/.test(src) && /hostSpoolHint/.test(src)],
  ['主机添加后显示可复制安装命令', /RemoteCacheCommand/.test(src) && /install_command/.test(src) && /copyCommand/.test(src)],
  ['安装命令框支持剪贴板与手动复制', /navigator\.clipboard/.test(src) && /selectText\(\)/.test(src) && /dsh-multi-server-monitor-cache-command/.test(src)],
  ['编辑远端主机表单显示安装命令', /isEdit && editing\.kind === 'ssh' && editing\.install_command/.test(src)],
  ['切换编辑主机时表单重新挂载', /key: editing \? `edit:\$\{editing\.name\}` : 'add'/.test(src)],
  ['推送目标使用折叠卡片', /id: 'target'/.test(src)],
  ['总览表有操作列', /t\('actions'\)/.test(src)],
  ['内存卡不再标 RSS 口径', !/\+ ` · \$\{memSource\}`/.test(src)],
  ['逐卡 GPU 明细显示显存使用率', /t\('vramPct'\)/.test(src) && /fmt\(g\.mem_used_pct, 1\)/.test(src)],
  ['GPU 总览标注卡平均利用率', /gpuCardsAvg/.test(src)],
  ['GPU 总览显存文案不是内存', /t\('vram'\)/.test(src) && /gpuCardsAvg[^\n]*t\('vram'\)/.test(src)],
  ['总览表有 GPU 列', /t\('mem'\)\),\n/.test(src) && /h\('th', \{ style: \{ \.\.\.S\.th, textAlign: 'right' \} \}, 'GPU'\)/.test(src)],
  ['概览有流量卡片', /h\(TrafficCard, \{/.test(src)],
  ['流量明细面板存在', /h\(TrafficPanel, \{/.test(src)],
  ['流量三视图页签', /trafficTabMonth/.test(src) && /trafficTabDay/.test(src) && /trafficTabFive/.test(src)],
  ['流量只看方向开关', /trafficOnlyDir/.test(src)],
  ['编辑主机有流量配额字段', /hostTrafficQuota/.test(src)],
  ['只有一块盘时不渲染盘卡', /if \(rows\.length <= 1\) return \[\]/.test(src)],
  ['单盘磁盘卡不显示重复的最满与低 inode', /diskDetailSingle/.test(src)],
  ['磁盘卡不再显示最满单盘行', !/diskWorst/.test(src)],
  ['进度条极值可见', /minWidth: \(Number\(pct\) \|\| 0\) > 0 \? '2px'/.test(src)],
  ['流量百分比两位小数', /value: fmt\(pct, 2\)/.test(src)],
  ['按月最多12条', /source\.slice\(-12\)/.test(src)],
  ['按天最多100条', /source\.slice\(-100\)\.reverse\(\)/.test(src)],
  ['5分钟最多100条', /all\.slice\(0, 100\)/.test(src)],
  ['流量明细默认10条可展开', /all\.slice\(-10\)/.test(src) && /capped\.slice\(0, 10\)/.test(src) && /trafficShowAll/.test(src)],
  ['流量重置日范围 1-30', /hostTrafficResetDay: '流量重置日（1-30）'/.test(src)],
  ['流量明细含 vnstat -l 与总数提示', /trafficSshLive/.test(src) && /vnstat \$\{ifaceArgs\}-l/.test(src) && /trafficTotalMonth/.test(src)],
  ['流量卡已用与预估用二进制实际流量单位', /value: fmtBytes\(used\)/.test(src)
    && /detail: t\('trafficMonth', \{ used: fmtBytes\(used\), quota: fmtBytes\(quota, 1000\) \}\)/.test(src)
    && /est: fmtBytes\(est\)/.test(src)
    && !/fmtBytes\(used, 1000\)/.test(src) && !/fmtBytes\(est, 1000\)/.test(src)],
  ['流量明细配额摘要已用量用二进制、配额用十进制', /used: fmtBytes\(summary\.used_bytes\),\n\s+quota: fmtBytes\(summary\.quota_bytes, 1000\),/.test(src)],
  ['流量明细标题不含 vnstat', /trafficDetail: '流量明细',/.test(src) && /trafficDetail: 'Traffic detail',/.test(src)
    && !/流量明细（vnstat）/.test(src) && !/Traffic detail \(vnstat\)/.test(src)],
  ['折叠面板不再外置显示 extra', /function CollapsiblePanel\(\{ id, title, t, children, defaultOpen = true, actions \}\)/.test(src)
    && !/extra \? h\('div'/.test(src) && /open \? children : null/.test(src)],
  ['基线完成摘要位于可折叠内容中', /id: 'baseline',\n\s+title: t\('baselineReady'\),\n\s+t,\n\s+\},\n(?:\s*\/\/[^\n]*\n)+\s+h\('div', \{ style: S\.small \}, t\('baselineProgressApplied'/.test(src)],
  ['基线已应用摘要位于可折叠内容中', /id: 'baseline',\n\s+title: t\('baselineAppliedTitle'\),\n\s+t,\n\s+\},\n\s+h\('div', \{ style: S\.small \}, t\('baselineAppliedAt'/.test(src)],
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
// 组件必须返回可展开的数组，不能返回 React 元素再展开
{
  const spread = src.match(/\.\.\.\s*h\(([A-Z]\w+)/g) || []
  console.log(`${spread.length === 0 ? 'PASS' : 'FAIL'}  没有对组件元素做展开（${spread.join(', ') || '无'}）`)
  const calls = (src.match(/\.\.\.([A-Z]\w+)\(\{/g) || []).map((m) => m.slice(3, -2))
  console.log(`      直接调用组件函数的处: ${calls.join(', ') || '无'}`)
  if (spread.length) process.exitCode = 1
}

process.exit(bad + missZh.length + missEn.length ? 1 : 0)

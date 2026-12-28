/**
 * 主机清单的校验与目录隔离。
 *
 * 主机名会变成目录名，地址会拼进 ssh 命令行，
 * 所以边界校验必须在这里挡住路径穿越和参数注入。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validateHost, hostDataDir, loadHosts, HOST_NAME_RE } from '../src/hosts.js'

const base = { name: 'web01', ssh: { host: '10.0.0.5', port: 22, user: 'root', keyPath: '~/.ssh/id_ed25519' } }

test('合法主机通过校验并补齐默认值', () => {
  const r = validateHost(base, [])
  assert.equal(r.ok, true)
  assert.equal(r.host.kind, 'ssh')
  assert.equal(r.host.enabled, true)
  assert.equal(r.host.ssh.port, 22)
  assert.equal(r.host.intervalSeconds, null)
})

test('主机名拒绝路径穿越与空值', () => {
  for (const name of ['', '../etc', 'a/b', '.hidden', 'a b', 'x'.repeat(40)]) {
    assert.equal(validateHost({ ...base, name }, []).ok, false, `应拒绝 ${JSON.stringify(name)}`)
  }
})

test('主机名拒绝重复', () => {
  const r = validateHost(base, ['web01'])
  assert.equal(r.ok, false)
  assert.match(r.error, /已存在/)
})

test('地址只接受域名与 IP 字符', () => {
  assert.equal(validateHost({ ...base, ssh: { host: 'example.com' } }, []).ok, true)
  assert.equal(validateHost({ ...base, ssh: { host: '10.0.0.5:22' } }, []).ok, true)
  assert.equal(validateHost({ ...base, ssh: { host: 'a b; rm -rf /' } }, []).ok, false)
  assert.equal(validateHost({ ...base, ssh: { host: '$(whoami)' } }, []).ok, false)
  assert.equal(validateHost({ ...base, ssh: { host: '' } }, []).ok, false)
})

test('端口与间隔范围被限制', () => {
  assert.equal(validateHost({ ...base, ssh: { ...base.ssh, port: 0 } }, []).ok, false)
  assert.equal(validateHost({ ...base, ssh: { ...base.ssh, port: 70000 } }, []).ok, false)
  assert.equal(validateHost({ ...base, intervalSeconds: 10 }, []).ok, false)
  assert.equal(validateHost({ ...base, intervalSeconds: 120 }, []).ok, true)
})

test('私钥路径拒绝换行注入', () => {
  const r = validateHost({ ...base, ssh: { ...base.ssh, keyPath: '/tmp/k\nrm -rf /' } }, [])
  assert.equal(r.ok, false)
})

test('每台主机数据目录彼此隔离', () => {
  const root = '/data'
  assert.notEqual(hostDataDir(root, 'web01'), hostDataDir(root, 'db01'))
  assert.ok(hostDataDir(root, 'web01').startsWith('/data/hosts/'))
})

test('loadHosts 在无文件时给出只有本机的默认清单', async () => {
  const list = await loadHosts('/nonexistent-path-for-test', 'myhost')
  assert.equal(list.hosts.length, 1)
  assert.equal(list.hosts[0].kind, 'local')
  assert.equal(list.hosts[0].name, 'myhost')
})

test('HOST_NAME_RE 接受常见命名', () => {
  for (const n of ['web01', 'db-1', 'a.b', 'Host_2']) assert.ok(HOST_NAME_RE.test(n), n)
})

test('迁移用复制而不是移动：原插件的数据目录必须保持完整', async () => {
  // 这是实际踩过的坑：迁移把 dsh-server-monitor 的 metrics 和 state.json 搬走了，
  // 那个插件随即采集失败、在看板上消失。
  const { mkdtemp, writeFile, readdir, readFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { migrateLocalData } = await import('../src/migrate.js')

  const root = await mkdtemp(join(tmpdir(), 'mon-migrate-'))
  const old = join(root, 'old')
  const target = join(root, 'new')
  await writeFile(join(root, '.keep'), '')
  const { mkdir } = await import('node:fs/promises')
  await mkdir(join(old, 'metrics'), { recursive: true })
  await writeFile(join(old, 'metrics', 'metrics-2026-12-01.jsonl'), '{"a":1}\n')
  await writeFile(join(old, 'state.json'), '{"alerts":{}}')

  await migrateLocalData(old, target)

  assert.deepEqual(await readdir(join(old, 'metrics')), ['metrics-2026-12-01.jsonl'], '原目录必须保留')
  assert.equal(await readFile(join(old, 'state.json'), 'utf8'), '{"alerts":{}}', '原 state.json 必须保留')
  assert.deepEqual(await readdir(join(target, 'metrics')), ['metrics-2026-12-01.jsonl'], '新目录要有一份')
  assert.equal(await readFile(join(target, 'state.json'), 'utf8'), '{"alerts":{}}')

  await rm(root, { recursive: true, force: true })
})

test('patch 条目 id 必须与原插件不同', async () => {
  // 两个插件的 cordis.patch.yml 都用 `- id: server-monitor` 时，
  // DSH loader 按 id 识别条目，后插入的会顶掉前一个，
  // 表现为侧边栏只剩一个入口、另一个插件的路由返回 400/503。
  const { readFile } = await import('node:fs/promises')
  const { fileURLToPath } = await import('node:url')
  const { dirname, join } = await import('node:path')
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  const yml = await readFile(join(root, 'cordis.patch.yml'), 'utf8')
  const id = yml.match(/^\s*- id:\s*(\S+)/m)?.[1]
  assert.equal(id, 'multi-server-monitor', '插件 patch 条目 id 必须唯一')
  assert.notEqual(id, 'server-monitor', '不能与原插件共用 id')
})

test('客户端 locale 命名空间不能与原插件重复', async () => {
  // 原插件注册的是 'server-monitor'。重复注册会让第二个插件的客户端同步失败，
  // 表现为插件页提示「本页面插件未能完成同步」，并只加载了其中一个。
  const { readFile } = await import('node:fs/promises')
  const { fileURLToPath } = await import('node:url')
  const { dirname, join } = await import('node:path')
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  const src = await readFile(join(root, 'client.js'), 'utf8')
  const ns = [...src.matchAll(/locale\.register\('([^']+)'/g)].map((m) => m[1])
  assert.deepEqual(ns, ['multi-server-monitor'], 'locale 命名空间必须唯一且与本插件同名')
  const bound = [...src.matchAll(/locale\.bind\('([^']+)'/g)].map((m) => m[1])
  assert.deepEqual(bound, ns, 'register 与 bind 必须用同一个命名空间')
})

test('label 与 name 分离：改名只动显示名，不动目录名', async () => {
  const { mkdtemp, writeFile, readFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { loadHosts, saveHosts, HOST_LABEL_RE } = await import('../src/hosts.js')

  const root = await mkdtemp(join(tmpdir(), 'hosts-label-'))
  await writeFile(join(root, 'hosts.json'), JSON.stringify({
    version: 1,
    hosts: [
      { name: 'ps', label: '训练机', kind: 'local', enabled: true },
      { name: 'code', label: '推理机', kind: 'ssh', enabled: true, ssh: { host: '10.0.0.9', port: 3021, user: 'xdl' } },
    ],
  }))

  const list = await loadHosts(root, 'ignored')
  assert.equal(list.hosts[0].name, 'ps', '目录名保持不变')
  assert.equal(list.hosts[0].label, '训练机', '显示名可以任意')
  assert.equal(list.hosts[1].name, 'code')
  assert.equal(list.hosts[1].label, '推理机')

  // 老数据没有 label 时回退到 name
  await writeFile(join(root, 'hosts.json'), JSON.stringify({
    version: 1,
    hosts: [{ name: 'ps', kind: 'local', enabled: true }],
  }))
  const legacy = await loadHosts(root, 'ignored')
  assert.equal(legacy.hosts[0].label, 'ps')

  await rm(root, { recursive: true, force: true })
})

test('显示名允许中文与空格，拒绝斜杠和换行', async () => {
  const { HOST_LABEL_RE } = await import('../src/hosts.js')
  assert.ok(HOST_LABEL_RE.test('训练机'))
  assert.ok(HOST_LABEL_RE.test('gpu box 1'))
  assert.ok(!HOST_LABEL_RE.test('a/b'))
  assert.ok(!HOST_LABEL_RE.test('a\nb'))
  assert.ok(!HOST_LABEL_RE.test(''))
})

test('每台主机的阈值文件互相独立', async () => {
  // 基线推荐按主机独立写盘：两台机器的推荐值不能互相覆盖。
  const { mkdtemp, mkdir, writeFile, readFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { hostDataDir } = await import('../src/hosts.js')

  const root = await mkdtemp(join(tmpdir(), 'thresholds-'))
  const a = hostDataDir(root, 'train')
  const b = hostDataDir(root, 'code')
  await mkdir(a, { recursive: true })
  await mkdir(b, { recursive: true })

  await writeFile(join(a, 'thresholds.json'), JSON.stringify({ 'cpu.util': { warn: 60, crit: 85 } }))
  await writeFile(join(b, 'thresholds.json'), JSON.stringify({ 'cpu.util': { warn: 90, crit: 98 } }))

  const ta = JSON.parse(await readFile(join(a, 'thresholds.json'), 'utf8'))
  const tb = JSON.parse(await readFile(join(b, 'thresholds.json'), 'utf8'))
  assert.equal(ta['cpu.util'].warn, 60)
  assert.equal(tb['cpu.util'].warn, 90, '两台主机阈值不能互相覆盖')
  assert.notEqual(join(a, 'thresholds.json'), join(b, 'thresholds.json'))

  await rm(root, { recursive: true, force: true })
})

test('远程主机支持远端缓存目录配置及默认值', () => {
  const live = validateHost(base, [])
  assert.equal(live.host.spoolDir, '/var/lib/dsh-monitor/spool')
  assert.equal(live.host.retentionDays, 7)

  const spool = validateHost({
    ...base,
    name: 'web02',
    spoolDir: '~/dsh-spool',
    retentionDays: 14,
  }, [])
  assert.equal(spool.ok, true)
  assert.equal(spool.host.spoolDir, '~/dsh-spool')
  assert.equal(spool.host.retentionDays, 14)
  assert.equal(validateHost({ ...base, spoolDir: '/tmp/a b' }, []).ok, false)
  assert.equal(validateHost({ ...base, retentionDays: 0 }, []).ok, false)
})

test('调度器不能在采集结束后重写 lastRunAt', async () => {
  // 实际故障：tick() 结束时又写了一次 lastRunAt，等于把「上次采集时刻」
  // 推迟到采集结束，结果每两拍才采一次——配置 60 秒实际 120 秒，
  // 配置 180 秒实际 240 秒。
  const { readFile } = await import('node:fs/promises')
  const { fileURLToPath } = await import('node:url')
  const { dirname, join } = await import('node:path')
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  const src = await readFile(join(root, 'index.js'), 'utf8')

  // tick() 内部（采样完成之后）不应再出现 rt.lastRunAt = ...
  const tickBody = src.slice(src.indexOf('async function tick(rt)'), src.indexOf('async function schedulerTick'))
  assert.ok(!/rt\.lastRunAt\s*=/.test(tickBody),
    'tick() 里不能写 lastRunAt，否则采集间隔会被推迟一个采集耗时')

  // 调度器里必须有：采集前写 lastRunAt
  assert.ok(/for \(const rt of batch\) rt\.lastRunAt = now/.test(src), '调度器应在采集前记录时刻')
  // 启动首采后要把 lastRunAt 对齐，避免首拍重复或漏采
  assert.ok(/rt\.lastRunAt = now - rt\.intervalSec \* 1000/.test(src), '启动时应把 lastRunAt 对齐到间隔之前')
})

test('runtimeOf 查不到主机时不能回退到本机', async () => {
  // 实际故障：查 code 的基线拿到的是 ps 的数据。
  // 原因之一是 runtimeOf 在查不到时静默返回本机，
  // 主机名打错也会悄悄显示另一台的数据。
  const { readFile } = await import('node:fs/promises')
  const { fileURLToPath } = await import('node:url')
  const { dirname, join } = await import('node:path')
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  const src = await readFile(join(root, 'index.js'), 'utf8')

  const fn = src.slice(src.indexOf('function runtimeOf(name)'), src.indexOf('function hostSummaryList'))
  assert.ok(/return runtimes\.get\(name\) \|\| null/.test(fn), '传了名字查不到必须是 null')
  assert.ok(!/runtimes\.get\(name\) \|\| runtimes\.get\(localEntry\.name\)/.test(fn),
    '不能回退到本机')
})

test('基线缓存重算必须带上主机目录', async () => {
  // 实际故障：baselineView 的缓存分支调用 refreshBaselineCache() 与 loadBaseline()
  // 都没传 dir，默认是 localDataDir，于是查 code 时重算并返回了 ps 的数据。
  const { readFile } = await import('node:fs/promises')
  const { fileURLToPath } = await import('node:url')
  const { dirname, join } = await import('node:path')
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  const src = await readFile(join(root, 'index.js'), 'utf8')

  assert.ok(/refreshBaselineCache\(\{ force: true, dataDir: dir, thresholds: hostThresholds \}\)/.test(src),
    '缓存重算要显式传 dataDir 与阈值')
  assert.ok(/const fresh = await loadBaseline\(dir\)/.test(src), '重读要带上 dir')
  // 不允许出现无参数的 force 刷新（会落到本机）
  assert.ok(!/refreshBaselineCache\(\{ force: true \}\)/.test(src),
    '不能有无参数的 force 刷新')
})

test('summary 的 host 字段必须是内部名，不能是显示名', async () => {
  // 实际故障：改名后 summary.host 返回了显示名 train，
  // 前端拿它请求 /trend，后端 runtimes.get('train') 查不到，返回 404。
  // 所有按主机取数的接口都受这个影响。
  const { readFile } = await import('node:fs/promises')
  const { fileURLToPath } = await import('node:url')
  const { dirname, join } = await import('node:path')
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  const src = await readFile(join(root, 'index.js'), 'utf8')

  assert.ok(/host: rt\.entry\.name,/.test(src), 'summary.host 必须是内部名')
  assert.ok(/host_label: rt\.entry\.label \|\| rt\.entry\.name/.test(src), '显示名单独给 host_label')
  // 只检查 summary 路由体内，采集记录里的 host 用显示名是有意的（推送正文要好看）
  const summaryRoute = src.slice(src.indexOf("path: `${ROUTE_PREFIX}/summary`"), src.indexOf("path: `${ROUTE_PREFIX}/refresh`"))
  assert.ok(!/host: rt\.entry\.label/.test(summaryRoute), 'summary.host 不能返回显示名')
})


test('主机校验保留流量配置并拒绝坏配额', () => {
  const base = { name: 'vps01', ssh: { host: '192.0.2.5', port: 22, user: 'root', keyPath: '' } }
  const ok = validateHost({ ...base, traffic: { quota: '2TB', direction: 'tx', resetDay: 1, interface: '' } }, [])
  assert.equal(ok.ok, true)
  assert.equal(ok.host.traffic.quota, '2TB')
  assert.equal(ok.host.traffic.direction, 'tx')
  const bad = validateHost({ ...base, traffic: { quota: 'nope' } }, [])
  assert.equal(bad.ok, false)
})

test('loadHosts 保留每台主机的流量配置', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const root = await mkdtemp(join(tmpdir(), 'hosts-traffic-'))
  await writeFile(join(root, 'hosts.json'), JSON.stringify({
    version: 1,
    hosts: [{
      name: 'vps', label: 'vps', kind: 'ssh', enabled: true,
      ssh: { host: '192.0.2.5', port: 22, user: 'root', keyPath: '' },
      traffic: { quota: '2TB', direction: 'tx', resetDay: 1, interface: 'enp1s0' },
    }],
  }))
  const list = await loadHosts(root, 'ignored')
  const vps = list.hosts.find((h) => h.name === 'vps')
  assert.deepEqual(vps.traffic, {
    quota: '2TB', direction: 'tx', resetDay: 1, interface: 'enp1s0',
  })
  await rm(root, { recursive: true, force: true })
})

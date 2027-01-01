/**
 * dsh-multi-server-monitor Client 半：侧边栏「服务器」入口 + 监控看板。
 *
 * 数据来自 Host 的 /api/dsh-multi-server-monitor/*，每 30 秒刷新。
 * 用户可以在这里改阈值、选推送目标，改完立即生效。
 */
window.__ModuleLoader__.load({
  id: 'dsh-multi-server-monitor',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const API = '/api/dsh-multi-server-monitor'
    const REFRESH_MS = 30000

    const zh = {
      nav: '服务器',
      title: '服务器监控',
      subtitle: '每 {sec} 秒采集一次',
      memByCgroup: '口径 cgroup',
      memByPss: '口径 PSS',
      memByRss: '口径 RSS（非 root，共享内存会重复计）',
      hostEdit: '编辑主机',
      hostLabel: '显示名',
      hostLocalNote: '本机只能改显示名与采集间隔，不能改连接参数。',
      hostUpdated: '已保存',
      hostInterval: '采集间隔（秒）',
      hostSpoolDir: '远端缓存目录（可选）',
      hostSpoolRetention: '缓存保留天数（可选）',
      hostSpoolHint: '可选：安装远端定时缓存后，监控端停机或掉线恢复时自动补拉缺失历史，平时仍用实时 SSH；未安装可忽略缓存设置。',
      remoteCacheInstallTitle: '远端定时缓存安装命令',
      remoteCacheInstallHint: '在监控主机终端执行下面这一条命令，自动完成脚本上传、解包和 systemd timer 安装；远端 sudo 需要密码时会提示一次。',
      copyCommand: '复制命令',
      copied: '已复制',
      edit: '编辑',
      actions: '操作',
      hostAdd: '＋ 添加主机',
      hostOverview: '主机总览',
      hostName: '主机',
      hostStatus: '状态',
      hostLastSeen: '最后采集',
      hostAddress: '地址',
      hostPort: '端口',
      hostUser: '用户名',
      hostKeyPath: '私钥路径',
      hostTest: '测试连接',
      hostTesting: '连接中…',
      hostTestOk: '连接成功',
      hostAdded: '已添加',
      hostHint: '目标机需要开启 SSH 并已配置免密登录（ssh-copy-id）。默认不安装任何东西，只用 sh 和 awk 读 /proc；可选的远端定时缓存需先在目标机安装快照脚本和 systemd timer，安装后出现缺口会自动补拉。',
      hostRemoveTitle: '确认删除 {name}？',
      hostRemoveDetail: '将同时删除这台主机的全部历史数据：采集记录、告警事件快照、告警状态与推送记录。此操作不可恢复。',
      hostRemoveConfirmBtn: '确认删除',
      statusOk: '正常',
      statusDown: '失联',
      statusPending: '等待首次采集',
      statusDisabled: '已暂停',
      justNow: '刚刚',
      minutesAgo: '分钟前',
      save: '保存',
      saving: '保存中…',
      cancel: '取消',
      remove: '删除',
      refresh: '刷新',
      refreshing: '采集中…',
      loading: '读取中…',
      noData: '还没有采集数据，首个采样点会在插件启动后约 2 秒内产生。',
      stale: '数据已 {min} 分钟未更新',
      error: '采集错误：{msg}',
      overview: '实时概览',
      cpu: 'CPU',
      mem: '内存',
      gpu: 'GPU',
      vramPct: '显存使用率',
      gpuCardsAvg: '{n} 卡平均利用率',
      vram: '显存',
      memTotal: '总量',
      swapLabel: 'Swap',
      memAttrHint: '进程合计口径',
      ofHost: '占整机',
      gpuNone: '无可用 GPU',
      cards: '卡',
      disk: '磁盘',
      load: '负载',
      iowait: 'IO 等待',
      avail: '可用',
      swap: 'Swap',
      cores: '核',
      topTitle: '资源占用 TOP',
      topCpu: 'CPU 占用 TOP',
      topMem: '内存占用 TOP',
      topGpu: 'GPU 占用 TOP',
      service: '服务',
      share: 'Usage',
      pidHint: '主进程 PID；+N 表示还有 N 个子进程',
      type: '类型',
      value: '数值',
      incidents: '告警事件',
      noIncidents: '暂无告警事件',
      thresholds: '阈值设置',
      thresholdsAdaptive: '⚠️ 初始估算值（{note}）。这些不是实测值，基线采集满 24 小时后会给出基于实测的推荐。',
      thresholdsRaidGroup: 'RAID（只有检测到阵列时才生效；坏盘与降级第一轮就报，换盘后自动恢复并推送）',
      thresholdsHint: '修改后下一轮采集（≤{sec} 秒）生效。告警值和严重值都留空 = 不检测不推送；勾选「记录但不推送」= 仍写事故与日志，只是不发 DSH-IM。',
      recordOnly: '记录但不推送',
      warn: '告警',
      crit: '严重',
      saveThresholds: '保存阈值',
      saved: '已保存',
      saveFailed: '保存失败：{reason}',
      target: '推送目标',
      targetHint: '超阈值时通过 DSH-IM 推送到这里。需先安装 DSH-IM 插件并配置目标。',
      noTargets: '未检测到 DSH-IM 目标。请先安装 DSH-IM 插件，并在其设置页新建投递目标。',
      targetSaved: '推送目标已保存',
      targetFailed: '保存失败：{reason}',
      cause: '主因',
      updated: '更新于 {time}',
      pushLog: '最近推送',
      noPush: '暂无推送记录',
      incidentsMore: '仅显示最近 10 条，另有 {n} 条更早记录见 events.log',
      diskNone: '没有可用的挂载点',
      diskDetail: '{n} 块盘 · {used} / {total} · 余 {free} · inode {inode}%',
      diskDetailSingle: '{used} / {total} · 余 {free}',
      raidTitle: 'RAID 健康',
      raidHealthy: '正常',
      raidDegraded: '异常',
      raidUnknown: '未读到',
      raidUnreadable: '工具已安装但读不到控制器数据。storcli 需要 root 才能打开 /dev/megaraid_sas_ioctl_node（加 disk 组不够，实测无效）。运行下面这条命令装一个 root 定时采集，插件就能读到：',
      raidNoTool: '未安装管理工具',
      raidController: '检测到控制器：{name}',
      raidInstallHint: '安装 storcli 后可监控物理盘状态、重建进度与电池健康。插件不会自动安装。',
      raidDownload: '下载 storcli',
      raidNoData: '暂无 RAID 数据（本轮采集未返回）',
      raidControllerLabel: '控制器',
      raidVd: '虚拟盘',
      raidPd: '物理盘在线',
      raidRebuild: '重建进度',
      raidBbu: '电池',
      raidTemp: '温度',
      raidBbuNone: '无',
      raidBbuOk: '正常',
      raidState_Optimal: '正常',
      raidState_Degraded: '降级',
      raidState_Offline: '离线',
      raidState_Rebuild: '重建中',
      raidState_Recovery: '恢复中',
      raidState_unknown: '未知',
      baselineCollecting: '基线采集中',
      baselineReady: '基线采集完成',
      baselineStale: '⚠️ 之后检测到中断约 {hours} 小时，推荐值来自中断前的数据。仍然可用，点「重新采集」可更新。',
      baselineAppliedTitle: '基线已应用',
      baselineAppliedAt: '于 {when} 应用了 {n} 项',
      baselineDismissed: '基线已忽略',
      baselineRestart: '重新采集',
      baselineRestartConfirm: '确认重新采集',
      baselineRestartWarn: '会清空当前 24 小时进度，重新计时',
      baselineRestarting: '正在重新采集…',
      baselineChanged: '{n} 项与当前不同',
      baselineProgress: '已采集 {done} / {total} 小时（{pct}%）',
      baselineSamples: '样本 {n} / {expect}（覆盖率 {cov}%）· 门槛 {min}（按 {sec} 秒间隔推导）',
      baselineEta: '还需 {h} 小时，预计 {eta} 完成',
      baselineApply: '应用推荐（{n} 项，其中 {changed} 项有变化）',
      baselineApplyOne: '应用',
      baselineRowApplied: '✓ 已应用',
      baselineActionCol: '操作',
      baselineApplying: '应用中…',
      baselineProgressApplied: '已应用 {applied}/{total} 项，{changed} 项与当前不同',
      baselineFailed: '应用失败：{msg}',
      baselineHint: '推荐值只做建议，不会自动应用。应用后可在下方「阈值设置」里继续手动微调。',
      policy: '告警策略',
      policyHint: '控制什么时候推送、推多少。保存后下一轮采集生效。',
      policyDailyLimit: '每日推送上限',
      policyDailyLimitHint: '0 = 不限制；超限的事件仍记录但不推送',
      policyCooldown: '冷却时间（分钟）',
      policyCooldownHint: '同一指标多久内不重复推送',
      policyForSamples: '连续超阈值次数',
      policyForSamplesHint: '× 采集间隔（默认 60s）',
      policyHysteresis: '回滞带（%）',
      policyHysteresisHint: '降到 阈值-该值 以下才算恢复',
      policyRecovery: '发送恢复通知',
      trend: '历史趋势',
      collapse: '收起',
      expand: '展开',
      trendError: '趋势数据读取失败：{msg}',
      trendMeta: '{n} 个采样点，聚合为 {buckets} 个点（每点 {bucket} 分钟）',
      trafficCard: '流量（{dir}）',
      trafficDirTx: '出站 (tx)',
      trafficDirRx: '入站 (rx)',
      trafficDirTotal: '合计 (tx+rx)',
      trafficDirShortTx: '出站',
      trafficDirShortRx: '入站',
      trafficDirShortTotal: '合计',
      trafficMonth: '本月 {used} / {quota}',
      trafficEstimate: '预估月底 {est}（{pct}%）',
      trafficEstimateNoPct: '预估月底 {est}',
      trafficNoQuota: '本月 {used}',
      trafficDataStart: '数据起始 {date}',
      trafficNoVnstat: '未检测到 vnstat',
      trafficInstallHint: '在主机上安装 vnstat 后可查看流量（如 apt install vnstat / yum install vnstat）。插件不会自动安装。',
      trafficWaiting: '等待首次采集…',
      trafficNoData: '还没有 vnstat 数据',
      trafficDetail: '流量明细',
      trafficDetailHint: 'vnstat 的按月 / 按天 / 5 分钟三档；配额只统计 {dir} 方向。',
      trafficTabMonth: '按月',
      trafficTabDay: '按天',
      trafficTabFive: '5 分钟',
      trafficColPeriod: '周期',
      trafficColTx: '出站 tx',
      trafficColRx: '入站 rx',
      trafficColTotal: '合计',
      trafficColAvg: '平均速率',
      trafficColTime: '时间',
      trafficColInstant: '瞬时速率',
      trafficEstimateRow: '当月估算',
      trafficDayEstimate: '今日估算',
      trafficPeakDay: '峰值日：{date} · {value}',
      trafficPeakFive: 'Top 3 峰值：{items}',
      trafficPeakBadge: '峰值',
      trafficOnlyDir: '只看{direction}列',
      trafficCycle: '配额周期自 {from} 起',
      trafficError: '流量明细读取失败：{msg}',
      trafficUpdated: 'vnstat 更新于 {time}',
      trafficShowAll: '显示全部 {n} 条',
      trafficShowLess: '收起',
      trafficTotalMonth: '共 {total} 个月（表格最多显示 {cap} 个月）',
      trafficTotalDay: '共 {total} 天（表格最多显示 {cap} 天）',
      trafficTotalFive: '共 {total} 条（表格最多显示 {cap} 条）',
      trafficSshHistory: 'SSH 查看全部：',
      trafficSshLive: '实时速率（vnstat -l）：',
      trafficNoQuotaShort: '未配置配额',
      hostTrafficQuota: '流量配额',
      hostTrafficDirection: '流量方向',
      hostTrafficResetDay: '流量重置日（1-30）',
      hostTrafficInterface: '流量网卡（留空自动）',
      hostTrafficHint: '配额用于本月{direction}百分比与告警；留空只看流量。支持 2TB / 500GB / 2TiB。',
    }
    const en = {
      nav: 'Server',
      title: 'Server monitor',
      subtitle: 'Sampled every {sec} seconds',
      overview: 'Overview',
      memByCgroup: 'by cgroup',
      memByPss: 'by PSS',
      memByRss: 'by RSS (non-root, shared memory counted twice)',
      hostEdit: 'Edit host',
      hostLabel: 'Display name',
      hostLocalNote: 'The local host has no connection settings; only its display name and interval can change.',
      hostUpdated: 'Saved',
      hostInterval: 'Interval (seconds)',
      hostSpoolDir: 'Remote cache directory (optional)',
      hostSpoolRetention: 'Cache retention (days, optional)',
      hostSpoolHint: 'Optional: with the remote timer cache installed, missing history is backfilled automatically after DSH downtime or a reconnect while live SSH stays primary; ignore this if no timer is installed.',
      remoteCacheInstallTitle: 'Remote timer cache install command',
      remoteCacheInstallHint: 'Run this single command on the monitoring host to upload the scripts, unpack them and install the systemd timer; remote sudo may prompt once for a password.',
      copyCommand: 'Copy command',
      copied: 'Copied',
      edit: 'Edit',
      actions: 'Actions',
      hostAdd: '+ Add host',
      hostOverview: 'Hosts',
      hostName: 'Host',
      hostStatus: 'Status',
      hostLastSeen: 'Last sample',
      hostAddress: 'Address',
      hostPort: 'Port',
      hostUser: 'User',
      hostKeyPath: 'Private key',
      hostTest: 'Test connection',
      hostTesting: 'Connecting…',
      hostTestOk: 'Connected',
      hostAdded: 'Added',
      hostHint: 'The target needs SSH enabled and key-based login (ssh-copy-id). Normally nothing is installed: the probe only uses sh and awk to read /proc. The optional remote timer cache needs the snapshot script and systemd timer installed on the target; the monitor then backfills gaps automatically.',
      hostRemoveTitle: 'Delete {name}?',
      hostRemoveDetail: 'This removes every record for this host: samples, incident snapshots, alert state and push history. It cannot be undone.',
      hostRemoveConfirmBtn: 'Delete',
      statusOk: 'OK',
      statusDown: 'Unreachable',
      statusPending: 'Awaiting first sample',
      statusDisabled: 'Paused',
      justNow: 'just now',
      minutesAgo: 'min ago',
      save: 'Save',
      saving: 'Saving…',
      cancel: 'Cancel',
      remove: 'Delete',
      refresh: 'Refresh',
      refreshing: 'Sampling…',
      loading: 'Loading…',
      noData: 'No sample yet. The first one appears about 2 seconds after the plugin starts.',
      stale: 'Data is {min} minutes old',
      error: 'Collection error: {msg}',
      cpu: 'CPU',
      mem: 'Memory',
      gpu: 'GPU',
      vramPct: 'VRAM usage',
      gpuCardsAvg: '{n}-card average utilization',
      vram: 'VRAM',
      memTotal: 'total',
      swapLabel: 'Swap',
      memAttrHint: 'By process attribution',
      ofHost: 'of host',
      gpuNone: 'No usable GPU',
      cards: 'card(s)',
      disk: 'Disks',
      load: 'Load',
      iowait: 'IO wait',
      avail: 'available',
      swap: 'Swap',
      cores: 'cores',
      topTitle: 'Resource TOP',
      topCpu: 'Top CPU',
      topMem: 'Top Memory',
      topGpu: 'Top GPU',
      service: 'Service',
      share: 'Usage',
      pidHint: 'Main process PID; +N counts its child processes',
      type: 'Type',
      value: 'Value',
      incidents: 'Incidents',
      noIncidents: 'No incidents',
      thresholds: 'Thresholds',
      thresholdsAdaptive: 'Initial estimate ({note}), not measured. A data-driven recommendation appears after 24 hours.',
      thresholdsRaidGroup: 'RAID (only applies when an array is present; failed drives and degradation alert on the first sample, recovery is pushed)',
      thresholdsHint: 'Changes apply on the next sample (within {sec} seconds). Leave both warn and crit empty to skip detection and pushes; check Record only to keep incidents and logs without sending DSH-IM.',
      recordOnly: 'Record only',
      warn: 'Warn',
      crit: 'Critical',
      saveThresholds: 'Save thresholds',
      saved: 'Saved',
      saveFailed: 'Save failed: {reason}',
      target: 'Alert destination',
      targetHint: 'Threshold breaches are pushed here through DSH-IM. Install DSH-IM and configure a target first.',
      noTargets: 'No DSH-IM target found. Install the DSH-IM plugin and create a delivery target in its settings.',
      targetSaved: 'Alert destination saved',
      targetFailed: 'Save failed: {reason}',
      cause: 'Cause',
      updated: 'Updated {time}',
      pushLog: 'Recent pushes',
      noPush: 'No pushes yet',
      incidentsMore: 'Showing the latest 10; {n} earlier records are in events.log',
      diskNone: 'No mounted filesystem',
      diskDetail: '{n} disks · {used} / {total} · {free} free · inode {inode}%',
      diskDetailSingle: '{used} / {total} · {free} free',
      raidTitle: 'RAID health',
      raidHealthy: 'Healthy',
      raidDegraded: 'Degraded',
      raidUnknown: 'Unreadable',
      raidUnreadable: 'The tool is installed but no controller data came back. storcli needs root to open /dev/megaraid_sas_ioctl_node; the disk group is not enough. Run this to install a root collector:',
      raidNoTool: 'management tool not installed',
      raidController: 'Controller: {name}',
      raidInstallHint: 'Install storcli to monitor physical drive state, rebuild progress and battery health. The plugin never installs it for you.',
      raidDownload: 'Download storcli',
      raidNoData: 'No RAID data from the last sample',
      raidControllerLabel: 'Controller',
      raidVd: 'Virtual drive',
      raidPd: 'Drives online',
      raidRebuild: 'Rebuilding',
      raidBbu: 'Battery',
      raidTemp: 'Temp',
      raidBbuNone: 'None',
      raidBbuOk: 'OK',
      raidState_Optimal: 'Optimal',
      raidState_Degraded: 'Degraded',
      raidState_Offline: 'Offline',
      raidState_Rebuild: 'Rebuilding',
      raidState_Recovery: 'Recovery',
      raidState_unknown: 'Unknown',
      baselineCollecting: 'Collecting baseline',
      baselineReady: 'Baseline ready',
      baselineStale: '⚠️ A gap of about {hours} hours was detected after this run. The recommendation comes from the data before it and is still usable; press Re-collect to refresh.',
      baselineAppliedTitle: 'Baseline applied',
      baselineAppliedAt: '{n} thresholds applied at {when}',
      baselineDismissed: 'Baseline dismissed',
      baselineRestart: 'Recollect',
      baselineRestartConfirm: 'Confirm restart',
      baselineRestartWarn: 'Clears the current 24-hour progress and starts over',
      baselineRestarting: 'Restarting baseline…',
      baselineChanged: '{n} differ from current',
      baselineProgress: '{done} / {total} hours collected ({pct}%)',
      baselineSamples: '{n} / {expect} samples ({cov}% coverage) · needs {min} (derived from the {sec}s interval)',
      baselineEta: '{h} hours left, ready around {eta}',
      baselineApply: 'Apply recommendations ({n}, {changed} change)',
      baselineApplyOne: 'Apply',
      baselineRowApplied: '✓ applied',
      baselineActionCol: 'Action',
      baselineApplying: 'Applying…',
      baselineProgressApplied: '{applied}/{total} applied, {changed} differ from current',
      baselineFailed: 'Apply failed: {msg}',
      baselineHint: 'Suggestions are advisory and never applied automatically. Fine-tune them below afterwards.',
      policy: 'Alert policy',
      policyHint: 'Controls when and how often alerts are pushed. Effective on the next sample.',
      policyDailyLimit: 'Daily push limit',
      policyDailyLimitHint: '0 = unlimited; over-limit events are still recorded',
      policyCooldown: 'Cooldown (minutes)',
      policyCooldownHint: 'Do not push the same metric again within this window',
      policyForSamples: 'Consecutive breaches',
      policyForSamplesHint: '× sampling interval (60 s by default)',
      policyHysteresis: 'Hysteresis (%)',
      policyHysteresisHint: 'Recovery needs to drop below threshold minus this',
      policyRecovery: 'Send recovery notices',
      trend: 'History',
      collapse: 'Collapse',
      expand: 'Expand',
      trendError: 'Could not load history: {msg}',
      trendMeta: '{n} samples aggregated into {buckets} points ({bucket} min each)',
      trafficCard: 'Traffic ({dir})',
      trafficDirTx: 'outbound (tx)',
      trafficDirRx: 'inbound (rx)',
      trafficDirTotal: 'total (tx+rx)',
      trafficDirShortTx: 'outbound',
      trafficDirShortRx: 'inbound',
      trafficDirShortTotal: 'total',
      trafficMonth: 'This month {used} / {quota}',
      trafficEstimate: 'Est. month end {est} ({pct}%)',
      trafficEstimateNoPct: 'Est. month end {est}',
      trafficNoQuota: 'This month {used}',
      trafficDataStart: 'data since {date}',
      trafficNoVnstat: 'vnstat not detected',
      trafficInstallHint: 'Install vnstat on the host to see traffic (e.g. apt install vnstat or yum install vnstat). The plugin never installs it.',
      trafficWaiting: 'Waiting for the first sample…',
      trafficNoData: 'No vnstat data yet',
      trafficDetail: 'Traffic detail',
      trafficDetailHint: 'vnstat monthly, daily and 5-minute views; quota counts {dir} only.',
      trafficTabMonth: 'Monthly',
      trafficTabDay: 'Daily',
      trafficTabFive: '5 min',
      trafficColPeriod: 'Period',
      trafficColTx: 'Outbound tx',
      trafficColRx: 'Inbound rx',
      trafficColTotal: 'Total',
      trafficColAvg: 'Avg rate',
      trafficColTime: 'Time',
      trafficColInstant: 'Rate',
      trafficEstimateRow: 'Est. month',
      trafficDayEstimate: 'Est. today',
      trafficPeakDay: 'Peak day: {date} · {value}',
      trafficPeakFive: 'Top 3 peaks: {items}',
      trafficPeakBadge: 'peak',
      trafficOnlyDir: 'Only {direction} column',
      trafficCycle: 'Quota cycle starts {from}',
      trafficError: 'Could not load traffic: {msg}',
      trafficUpdated: 'vnstat updated {time}',
      trafficShowAll: 'Show all {n}',
      trafficShowLess: 'Show less',
      trafficTotalMonth: '{total} months in total (table shows at most {cap})',
      trafficTotalDay: '{total} days in total (table shows at most {cap})',
      trafficTotalFive: '{total} entries in total (table shows at most {cap})',
      trafficSshHistory: 'Full history via SSH:',
      trafficSshLive: 'Live rate (vnstat -l):',
      trafficNoQuotaShort: 'No quota',
      hostTrafficQuota: 'Traffic quota',
      hostTrafficDirection: 'Traffic direction',
      hostTrafficResetDay: 'Traffic reset day (1-30)',
      hostTrafficInterface: 'Traffic interface (auto if blank)',
      hostTrafficHint: 'Quota drives this month’s {direction} percentage and alerts; leave blank for statistics only. Accepts 2TB / 500GB / 2TiB.',
    }

    const METRIC_LABELS = {
      'cpu.util': 'CPU 使用率', 'cpu.iowait': 'IO 等待', 'cpu.steal': 'CPU 被抢',
      'load.per_core': '负载/核', 'mem.used_pct': '内存使用率', 'mem.psi_some': '内存压力',
      'io.psi_some': 'IO 压力', 'swap.used_pct': 'Swap 使用率', 'net.retrans_pct': 'TCP 重传率',
      'gpu.util': 'GPU 利用率', 'gpu.mem_pct': 'GPU 显存', 'gpu.temp': 'GPU 温度',
      'gpu.power_pct': 'GPU 功耗', 'disk.used_pct': '磁盘使用率', 'disk.inode_pct': 'inode 使用率',
      'disk.io_util': '磁盘繁忙度', 'disk.io_await': '磁盘等待',
      'raid.vd_degraded': 'RAID 虚拟盘降级', 'raid.pd_failed': 'RAID 坏盘',
      'raid.rebuild_active': 'RAID 重建中', 'raid.temp': 'RAID 控制器温度',
      'traffic.quota_pct': '流量配额',
    }

    /**
     * 指标展示顺序：两处共用，保证「阈值设置」与「基线推荐」的行序一致。
     *
     * 按语义分组而不是字母序：
     *   主机资源（CPU/内存/Swap） → GPU → 磁盘 → 负载与故障信号
     * 字母序会把 cpu.steal 排在 cpu.util 前面，读起来没有逻辑。
     */
    const METRIC_ORDER = [
      'cpu.util', 'mem.used_pct', 'swap.used_pct',
      'gpu.util', 'gpu.mem_pct', 'gpu.temp', 'gpu.power_pct',
      'disk.used_pct', 'disk.inode_pct', 'disk.io_util', 'disk.io_await',
      'load.per_core', 'cpu.iowait', 'cpu.steal', 'mem.psi_some', 'io.psi_some',
      'net.retrans_pct', 'traffic.quota_pct',
    ]

    /** 按 METRIC_ORDER 排序，未列出的按字母序接在最后。 */
    /** RAID 行单独一组，排在最后；其余按固定顺序。 */
    function isRaidKey(k) { return k.startsWith('raid.') }

    function sortByMetricOrder(keys) {
      const rank = (k) => {
        const i = METRIC_ORDER.indexOf(k)
        return i === -1 ? METRIC_ORDER.length : i
      }
      return [...keys].sort((a, b) => {
        // RAID 键统一排到最后
        const ra = isRaidKey(a) ? 1 : 0
        const rb = isRaidKey(b) ? 1 : 0
        if (ra !== rb) return ra - rb
        const d = rank(a) - rank(b)
        return d !== 0 ? d : a.localeCompare(b)
      })
    }

    const S = {
      wrap: {
        display: 'flex', flexDirection: 'column', gap: '18px',
        padding: '20px 24px 48px', height: '100%', overflowY: 'auto',
        fontSize: '13px', color: 'var(--dsw-alias-text-primary, inherit)',
      },
      header: { display: 'flex', alignItems: 'baseline', gap: '10px', flexWrap: 'wrap' },
      h1: { margin: 0, fontSize: '17px', fontWeight: 600 },
      sub: { fontSize: '12px', opacity: 0.6 },
      row: { display: 'flex', gap: '12px', flexWrap: 'wrap' },
      card: {
        flex: '1 1 200px', minWidth: '170px',
        border: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.25))',
        borderRadius: '10px', padding: '12px 14px',
        background: 'var(--dsw-alias-bg-elevated, transparent)',
      },
      cardLabel: { fontSize: '12px', opacity: 0.6, marginBottom: '6px' },
      big: { fontSize: '22px', fontWeight: 600, lineHeight: 1.2 },
      small: { fontSize: '11px', opacity: 0.6, marginTop: '4px' },
      section: { display: 'flex', flexDirection: 'column', gap: '8px' },
      // 每个大区块的外框卡片
      panel: {
        display: 'flex', flexDirection: 'column', gap: '10px',
        border: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.25))',
        borderRadius: '10px', padding: '14px 16px',
        background: 'var(--dsw-alias-bg-elevated, transparent)',
        // 窄屏（手机浏览器）下，表格里的固定宽度列会把卡片撑破：
        // flex 子项默认 min-width:auto，必须显式归零才能让内部的滚动容器生效。
        minWidth: 0,
        boxSizing: 'border-box',
        maxWidth: '100%',
      },
      // 表格横向滚动容器：列多时自己滚，不撑破卡片
      tableWrap: {
        width: '100%',
        minWidth: 0,
        overflowX: 'auto',
        WebkitOverflowScrolling: 'touch',
      },
      panelHeader: {
        display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap',
      },
      sectionTitle: { fontSize: '13px', fontWeight: 600, margin: 0 },
      subTitle: { fontSize: '12px', fontWeight: 600, opacity: 0.75, marginTop: '2px' },
      divider: {
        height: '1px', margin: '6px 0',
        background: 'var(--dsw-alias-border-subtle, rgba(128,128,128,.25))',
      },
      // 表格给一个最小宽度，窄屏时由外层 tableWrap 横向滚动，而不是压缩列
      table: { width: '100%', minWidth: '420px', borderCollapse: 'collapse', fontSize: '12px' },
      th: {
        textAlign: 'left', padding: '6px 8px', opacity: 0.6, fontWeight: 500,
        borderBottom: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.25))',
        // 表头不能换行：「最后采集」在手机窄屏上会被拆成两行，表头跟着变高
        whiteSpace: 'nowrap',
      },
      td: { padding: '6px 8px', borderBottom: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.12))' },
      btn: {
        padding: '5px 12px', borderRadius: '7px', fontSize: '12px', cursor: 'pointer',
        border: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.3))',
        background: 'var(--dsw-alias-bg-elevated, transparent)',
        color: 'inherit', fontFamily: 'inherit',
      },
      input: {
        width: '76px', padding: '3px 6px', borderRadius: '6px', fontSize: '12px',
        border: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.3))',
        background: 'transparent', color: 'inherit', fontFamily: 'inherit',
      },
      select: {
        padding: '5px 8px', borderRadius: '7px', fontSize: '12px', maxWidth: '340px',
        border: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.3))',
        background: 'transparent', color: 'inherit', fontFamily: 'inherit',
      },
      badge: (level) => ({
        display: 'inline-block', padding: '1px 7px', borderRadius: '999px', fontSize: '11px',
        background: level === 'critical' ? 'rgba(220,60,60,.16)' : 'rgba(230,150,30,.16)',
        color: level === 'critical' ? '#d64545' : '#c07f18',
      }),
      bar: { height: '4px', borderRadius: '2px', background: 'rgba(128,128,128,.2)', marginTop: '6px', overflow: 'hidden' },
      barFill: (pct, tone) => ({
        height: '100%', width: `${Math.min(100, Math.max(0, pct || 0))}%`,
        // 0.13% 的流量配额进度条在 4px 高、几百像素宽的条里不足 1 像素，
        // 看起来像没有进度条。非零时给 2px 最小宽度，仍按真实比例填充。
        minWidth: (Number(pct) || 0) > 0 ? '2px' : '0',
        background: tone || 'var(--dsw-alias-accent, #4a7dff)',
      }),
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '11px' },
      notice: {
        padding: '8px 12px', borderRadius: '8px', fontSize: '12px',
        background: 'rgba(230,150,30,.12)', color: '#c07f18',
      },
    }

    const fmt = (v, d = 1) => {
      if (v === null || v === undefined || Number.isNaN(v)) return '—'
      const n = Number(v)
      return d === 0 ? String(Math.round(n)) : n.toFixed(d)
    }

    /** 毫秒时间戳 → 本地「MM-DD HH:mm:ss」，不标时区。 */
    function fmtLocalTime(ms) {
      if (!Number.isFinite(Number(ms))) return '—'
      const d = new Date(Number(ms))
      const p = (n) => String(n).padStart(2, '0')
      return `${p(d.getMonth() + 1)}-${p(d.getDate())} `
        + `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
    }

    /** 字节格式化：base=1024 与 vnstat 输出一致；base=1000 用于配额（云厂商计费口径）。 */
    function fmtBytes(n, base = 1024, digits = 2) {
      if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—'
      const units = base === 1000
        ? ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
        : ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
      let v = Number(n)
      let i = 0
      while (v >= base && i < units.length - 1) { v /= base; i += 1 }
      if (i === 0) return `${Math.round(v)} B`
      const fixed = v.toFixed(digits).replace(/\.?0+$/, '')
      return `${fixed} ${units[i]}`
    }

    function fmtRate(bps) {
      if (bps === null || bps === undefined || !Number.isFinite(Number(bps))) return '—'
      const b = Number(bps)
      if (b >= 1e6) return `${(b / 1e6).toFixed(2)} Mbit/s`
      if (b >= 1e3) return `${(b / 1e3).toFixed(2)} kbit/s`
      return `${Math.round(b)} bit/s`
    }

    /** 流量方向 → 文案键。 */
    function trafficDirKey(dir, short) {
      if (dir === 'rx') return short ? 'trafficDirShortRx' : 'trafficDirRx'
      if (dir === 'total') return short ? 'trafficDirShortTotal' : 'trafficDirTotal'
      return short ? 'trafficDirShortTx' : 'trafficDirTx'
    }

    function Card({ label, value, unit, detail, pct, tone, sub, subTone, title }) {
      return h('div', { style: S.card, title: title || undefined },
        h('div', { style: S.cardLabel }, label),
        h('div', { style: S.big }, value,
          unit ? h('span', { style: { fontSize: '13px', opacity: 0.6 } }, ` ${unit}`) : null),
        pct !== undefined ? h('div', { style: S.bar }, h('div', { style: S.barFill(pct, tone) })) : null,
        detail ? h('div', { style: S.small }, detail) : null,
        sub
          ? h('div', {
            style: {
              fontSize: '11px', marginTop: '3px',
              color: subTone === 'warn' ? '#c07f18' : 'inherit',
              opacity: subTone === 'warn' ? 1 : 0.6,
            },
          }, sub)
          : null,
      )
    }

    /**
     * 磁盘明细小卡片：每个挂载点一张，放进实时概览。
     *
     * 与概览里的「磁盘」合计卡并列，回答「具体哪块盘」。
     * 只显示主挂载点（同盘 bind mount 与 <0.1% 的小分区已过滤）。
     */
    function DiskMiniCards({ disks, t }) {
      const valid = (disks || []).filter((d) => d.used_pct !== null && d.used_pct !== undefined)
      const byDev = new Map()
      for (const d of valid) {
        const key = d.block_dev || d.dev || d.mount
        const prev = byDev.get(key)
        if (!prev || d.mount.length < prev.mount.length) byDev.set(key, d)
      }
      const rows = [...byDev.values()]
        .filter((d) => !d.minor)
        .sort((a, b) => (b.used_pct ?? 0) - (a.used_pct ?? 0))
      // 只有一块磁盘时，总量卡已经说明问题；再列一张同样的盘卡是重复信息
      if (rows.length <= 1) return []

      const human = (bytes) => {
        const n = Number(bytes) || 0
        const g = n / 2 ** 30
        if (g >= 1024) return `${(g / 1024).toFixed(1)} TiB`
        if (g >= 1) return `${g.toFixed(0)} GiB`
        return `${(n / 2 ** 20).toFixed(0)} MiB`
      }

      return rows.map((d) => h(Card, {
        key: d.mount,
        label: d.mount,
        value: fmt(d.used_pct, d.used_pct < 10 ? 2 : 1),
        unit: '%',
        pct: d.used_pct,
        tone: (d.used_pct ?? 0) >= 85 ? '#d64545' : (d.used_pct ?? 0) >= 70 ? '#c07f18' : undefined,
        // 容量与已用都给出：百分比会掩盖绝对量，
        // 28 TiB 的盘 1.58% 其实是 445 GiB
        detail: `${human(d.used_bytes)} / ${human(d.total_bytes)}`,
      }))
    }

    /**
     * 流量卡片（实时概览）。
     * 只统计 direction 指定的方向；Vultr 只计出站（tx）。
     */
    function TrafficCard({ traffic, caps, config, t }) {
      const cfg = config || {}
      const dir = (traffic && traffic.direction) || cfg.direction || 'tx'
      const label = t('trafficCard', { dir: t(trafficDirKey(dir, true)) })
      const hasVnstat = Boolean(caps?.available)
      if (!hasVnstat) {
        if (!cfg.quota) return null
        return h(Card, {
          label,
          value: '—',
          detail: t('trafficNoVnstat'),
          sub: t('trafficInstallHint'),
        })
      }
      if (!traffic || traffic.used_bytes === null || traffic.used_bytes === undefined) {
        return h(Card, { label, value: '—', detail: t('trafficWaiting') })
      }
      const quota = traffic.quota_bytes
      const used = traffic.used_bytes
      const est = traffic.estimate_bytes
      const dataStart = traffic.created_local
        ? ` · ${t('trafficDataStart', { date: traffic.created_local })}`
        : ''
      if (quota) {
        const pct = Number(traffic.quota_pct) || 0
        const estText = est !== null && est !== undefined
          ? (traffic.estimate_pct !== null && traffic.estimate_pct !== undefined
            ? t('trafficEstimate', { est: fmtBytes(est), pct: fmt(traffic.estimate_pct, 2) })
            : t('trafficEstimateNoPct', { est: fmtBytes(est) }))
          : null
        return h(Card, {
          label,
          value: fmt(pct, 2),
          unit: '%',
          pct,
          tone: pct >= 95 ? '#d64545' : pct >= 80 ? '#c07f18' : undefined,
          // 用量与预估按 vnstat 的二进制单位显示，与流量明细和实际出站一致；
          // 配额本身仍按云厂商计费口径（十进制）显示。
          detail: t('trafficMonth', { used: fmtBytes(used), quota: fmtBytes(quota, 1000) }),
          sub: estText ? `${estText}${dataStart}` : (dataStart ? dataStart.slice(3) : null),
        })
      }
      return h(Card, {
        label,
        value: fmtBytes(used),
        detail: est !== null && est !== undefined
          ? t('trafficEstimateNoPct', { est: fmtBytes(est) })
          : t('trafficNoQuotaShort'),
        sub: dataStart ? dataStart.slice(3) : null,
      })
    }

    /**
     * 流量明细面板：按月 / 按天 / 5 分钟三个视图，对应 vnstat -m / -d / -5。
     *
     * 数据来自 /traffic（读主机的 vnstat 缓存，面板不直接跑 SSH）。
     * 配额只看配置的方向（默认 tx）。需要时数据还没采集到就先显示等待。
     */
    function TrafficPanel({ host, caps, config, t }) {
      const cfg = config || {}
      const hasVnstat = Boolean(caps?.available)
      const hasQuota = Boolean(cfg.quota)
      const [data, setData] = React.useState(null)
      const [error, setError] = React.useState('')
      const [tab, setTab] = React.useState('month')
      const [expanded, setExpanded] = React.useState(false)
      const [onlyDir, setOnlyDir] = React.useState(false)
      const load = React.useCallback(async () => {
        try {
          const q = host ? `?host=${encodeURIComponent(host)}` : ''
          const r = await fetch(API + '/traffic' + q, { credentials: 'same-origin' })
          if (!r.ok) throw new Error('HTTP ' + r.status)
          setData(await r.json())
          setError('')
        } catch (e) {
          setError(String(e?.message ?? e))
        }
      }, [host])
      React.useEffect(() => { load() }, [load])
      React.useEffect(() => {
        const id = setInterval(load, REFRESH_MS * 2)
        return () => clearInterval(id)
      }, [load])

      if (!hasVnstat && !hasQuota) return null

      const detail = data?.detail || null
      const summary = data?.summary || null
      const dir = summary?.direction || cfg.direction || 'tx'
      const dirLabel = t(trafficDirKey(dir, true))
      const ifaceArgs = detail?.interface ? `-i ${detail.interface} ` : ''
      const codeStyle = {
        ...S.mono, display: 'inline-block', padding: '1px 6px', borderRadius: '4px',
        background: 'rgba(128,128,128,.12)', whiteSpace: 'nowrap',
      }
      /** 表格下方：实际总数 + SSH 查询命令 + vnstat -l 实时速率命令。 */
      const footer = (totalKey, total, cap, flag) => h('div', {
        style: { ...S.small, display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '6px' },
      },
        h('div', null, t(totalKey, { total, cap })),
        h('div', null,
          t('trafficSshHistory'), ' ',
          h('code', { style: codeStyle }, `vnstat ${ifaceArgs}${flag} ${total}`)),
        h('div', null,
          t('trafficSshLive'), ' ',
          h('code', { style: codeStyle }, `vnstat ${ifaceArgs}-l`)))

      if (!hasVnstat && hasQuota) {
        return h(CollapsiblePanel, { id: 'traffic', title: t('trafficDetail'), t },
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
            h('div', { style: S.small }, t('trafficNoVnstat')),
            h('div', { style: S.small }, t('trafficInstallHint'))))
      }
      if (!detail) {
        return h(CollapsiblePanel, { id: 'traffic', title: t('trafficDetail'), t },
          error ? h('div', { style: S.notice }, t('trafficError', { msg: error }))
            : h('div', { style: S.small }, t('trafficWaiting')))
      }

      const dirValue = (r) => {
        const rx = Number(r.rx) || 0
        const tx = Number(r.tx) || 0
        if (dir === 'rx') return rx
        if (dir === 'total') return rx + tx
        return tx
      }

      const colsFor = (isFive) => {
        const cols = [{
          key: 'period',
          label: isFive ? t('trafficColTime') : t('trafficColPeriod'),
          get: (r) => (isFive
            ? `${r.date ? String(r.date).slice(5) : ''} ${r.time || ''}`.trim()
            : (tab === 'month' ? r.month : r.date)),
        }]
        const txCol = { key: 'tx', label: t('trafficColTx'), get: (r) => r.tx, bold: dir === 'tx' }
        const rxCol = { key: 'rx', label: t('trafficColRx'), get: (r) => r.rx, bold: dir === 'rx' }
        const totalCol = {
          key: 'total',
          label: t('trafficColTotal'),
          get: (r) => (Number(r.rx) || 0) + (Number(r.tx) || 0),
          bold: dir === 'total',
        }
        if (onlyDir) {
          cols.push(dir === 'rx' ? rxCol : dir === 'total' ? totalCol : txCol)
        } else {
          cols.push(txCol, rxCol, totalCol)
        }
        cols.push({
          key: 'rate',
          label: isFive ? t('trafficColInstant') : t('trafficColAvg'),
          get: (r) => fmtRate(r.avg_bps),
        })
        return cols
      }

      const renderTable = (rows, isFive) => {
        const cols = colsFor(isFive)
        return h('div', { style: S.tableWrap }, h('table', { style: S.table },
          h('thead', null, h('tr', null, cols.map((c) => h('th', {
            key: c.key,
            style: {
              ...S.th, whiteSpace: 'nowrap',
              textAlign: c.key === 'period' ? 'left' : 'right',
            },
          }, c.label)))),
          h('tbody', null, rows.map((r, i) => h('tr', {
            key: r._key ?? i,
            style: (r._highlight || r._peak) ? { background: 'rgba(192,127,24,.12)' } : undefined,
          }, cols.map((c) => {
            const v = c.get(r)
            const text = c.key === 'rate' || c.key === 'period' ? v : fmtBytes(v, 1024)
            return h('td', {
              key: c.key,
              style: {
                ...S.td, whiteSpace: 'nowrap',
                textAlign: c.key === 'period' ? 'left' : 'right',
                fontWeight: c.bold ? 600 : undefined,
                opacity: r._estimate ? 0.75 : undefined,
                fontStyle: r._estimate ? 'italic' : undefined,
              },
            }, r._peak && c.key === 'period' ? `${text} ${t('trafficPeakBadge')}` : text)
          }))))
        ))
      }

      const body = []
      const headParts = []
      if (detail.interface) headParts.push(detail.interface)
      if (detail.updated_local) headParts.push(t('trafficUpdated', { time: detail.updated_local }))
      if (summary?.cycle_start && summary.reset_day !== 1) {
        headParts.push(t('trafficCycle', { from: summary.cycle_start }))
      }
      if (headParts.length) body.push(h('div', { key: 'head', style: S.small }, headParts.join(' · ')))
      if (summary && summary.quota_bytes) {
        body.push(h('div', { key: 'quota', style: S.small },
          t('trafficMonth', {
            used: fmtBytes(summary.used_bytes),
            quota: fmtBytes(summary.quota_bytes, 1000),
          })
          + (summary.quota_pct !== null && summary.quota_pct !== undefined
            ? `（${fmt(summary.quota_pct, 2)}%）` : '')))
      }
      body.push(h('div', { key: 'hint', style: S.small },
        t('trafficDetailHint', { dir: t(trafficDirKey(dir, false)) })))

      const tabBtn = (id, label) => h('button', {
        key: id,
        onClick: () => { setTab(id); setExpanded(false) },
        style: {
          ...S.btn, padding: '3px 9px',
          background: tab === id ? 'var(--dsw-alias-bg-selected, rgba(128,128,128,.16))' : 'transparent',
          opacity: tab === id ? 1 : 0.6,
        },
      }, label)
      body.push(h('div', { key: 'tabs', style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' } },
        tabBtn('month', t('trafficTabMonth')),
        tabBtn('day', t('trafficTabDay')),
        tabBtn('five', t('trafficTabFive')),
        h('label', {
          style: {
            ...S.small, display: 'inline-flex', alignItems: 'center', gap: '4px',
            marginLeft: 'auto', marginTop: 0, whiteSpace: 'nowrap',
          },
        },
          h('input', {
            type: 'checkbox',
            checked: onlyDir,
            onChange: (e) => setOnlyDir(e.target.checked),
          }),
          t('trafficOnlyDir', { direction: dirLabel })),
      ))

      if (tab === 'month') {
        const source = detail.months || []
        const all = source.slice(-12)
        // 默认显示最近 10 个月，点「显示全部」展开到最多 12 个月
        const visible = expanded ? all : all.slice(-10)
        const rows = visible.map((m) => ({ ...m, _key: m.month }))
        if (detail.estimate?.month) {
          rows.push({
            _key: 'estimate',
            _estimate: true,
            month: t('trafficEstimateRow'),
            rx: detail.estimate.month.rx,
            tx: detail.estimate.month.tx,
          })
        }
        body.push(h('div', { key: 'table' }, rows.length ? renderTable(rows, false)
          : h('div', { style: S.small }, t('trafficNoData'))))
        if (all.length > 10) {
          body.push(h('div', { key: 'expand' }, h('button', {
            style: S.btn,
            onClick: () => setExpanded((v) => !v),
          }, expanded ? t('trafficShowLess') : t('trafficShowAll', { n: all.length }))))
        }
        body.push(h('div', { key: 'footer' },
          footer('trafficTotalMonth', source.length, 12, '-m')))
      } else if (tab === 'day') {
        const source = detail.days || []
        const all = source.slice(-100).reverse()
        const visible = expanded ? all : all.slice(0, 10)
        const peak = all.reduce((best, r) => {
          if (!best) return r
          return dirValue(r) > dirValue(best) ? r : best
        }, null)
        if (peak && dirValue(peak) > 0) {
          body.push(h('div', { key: 'peak', style: S.small },
            t('trafficPeakDay', { date: peak.date, value: fmtBytes(dirValue(peak), 1024) })))
        }
        const rows = visible.map((r) => ({
          ...r,
          _key: r.date,
          _peak: Boolean(peak && peak.date === r.date && dirValue(r) > 0),
        }))
        if (detail.estimate?.day) {
          rows.push({
            _key: 'estimate-day',
            _estimate: true,
            date: t('trafficDayEstimate'),
            rx: detail.estimate.day.rx,
            tx: detail.estimate.day.tx,
          })
        }
        body.push(h('div', { key: 'table' }, rows.length ? renderTable(rows, false)
          : h('div', { style: S.small }, t('trafficNoData'))))
        if (all.length > 10) {
          body.push(h('div', { key: 'expand' }, h('button', {
            style: S.btn,
            onClick: () => setExpanded((v) => !v),
          }, expanded ? t('trafficShowLess') : t('trafficShowAll', { n: all.length }))))
        }
        body.push(h('div', { key: 'footer' },
          footer('trafficTotalDay', source.length, 100, '-d')))
      } else {
        const all = [...(detail.five || [])].reverse()
        const top = [...all].sort((a, b) => dirValue(b) - dirValue(a))
          .slice(0, 3).filter((r) => dirValue(r) > 0)
        if (top.length) {
          const items = top.map((r) => `${r.date ? String(r.date).slice(5) : ''} ${r.time || ''} ${fmtBytes(dirValue(r), 1024)}`.trim())
          body.push(h('div', { key: 'peak', style: S.small }, t('trafficPeakFive', { items: items.join(' · ') })))
        }
        const peakSet = new Set(top.map((r) => r.ts_ms))
        const capped = all.slice(0, 100)
        const shown = expanded ? capped : capped.slice(0, 10)
        const rows = shown.map((r) => ({
          ...r,
          _key: String(r.ts_ms),
          _peak: peakSet.has(r.ts_ms),
          _highlight: peakSet.has(r.ts_ms),
        }))
        body.push(h('div', { key: 'table' }, rows.length ? renderTable(rows, true)
          : h('div', { style: S.small }, t('trafficNoData'))))
        if (capped.length > 10) {
          body.push(h('div', { key: 'expand' }, h('button', {
            style: S.btn,
            onClick: () => setExpanded((v) => !v),
          }, expanded ? t('trafficShowLess') : t('trafficShowAll', { n: capped.length }))))
        }
        body.push(h('div', { key: 'footer' },
          footer('trafficTotalFive', all.length, 100, '-5')))
      }

      return h(CollapsiblePanel, { id: 'traffic', title: t('trafficDetail'), t },
        error ? h('div', { style: S.notice }, t('trafficError', { msg: error })) : null,
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } }, ...body))
    }

    /** 虚拟盘状态 → 文案键。固定表，不做字符串拼接，便于静态检查。 */
    const RAID_STATE_LABEL = {
      Optimal: 'raidState_Optimal',
      Degraded: 'raidState_Degraded',
      'Partially Degraded': 'raidState_Degraded',
      Offline: 'raidState_Offline',
      Rebuild: 'raidState_Rebuild',
      Recovery: 'raidState_Recovery',
    }

    /**
     * RAID 卡片。
     *
     * 三种状态：
     *   1. 没有 RAID 控制器 → 不渲染（普通用户看不到任何东西）
     *   2. 有控制器但没有 storcli → 显示「安装」按钮，点了给出安装命令
     *   3. 有数据 → 显示虚拟盘状态、物理盘在线数、电池、温度
     *
     * 不自动安装：安装需要 root，而且不同厂商的包不一样，
     * 让用户看到命令自己决定更安全。
     */
    function RaidCard({ raid, probe, installer, t }) {
      const hasController = Boolean(probe?.controller)
      // 既没有硬件控制器、也没有任何 RAID 数据（含 mdadm）→ 不渲染
      if (!hasController && !raid) return null

      // 有硬件控制器、没工具，且 mdadm 也没数据 → 提示装 StorCLI
      if (hasController && !probe.tool && !raid) {
        return h(CollapsiblePanel, {
          id: 'raid',
          title: t('raidTitle'),
          t,
          actions: h('span', { style: { ...S.small, marginTop: 0 } }, t('raidNoTool')),
        },
          h('div', { style: { ...S.small, marginTop: 0 } }, t('raidController', { name: probe.controller })),
          h('div', { style: { ...S.small, marginTop: 0 } }, t('raidInstallHint')),
          h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
            h('a', {
              href: 'https://www.broadcom.com/support/download-search?pg=&pf=&pn=&po=&pa=&dk=storcli',
              target: '_blank', rel: 'noreferrer',
              style: { ...S.btn, textDecoration: 'none', display: 'inline-block' },
            }, t('raidDownload')),
            h('code', {
              style: {
                ...S.small, marginTop: 0, padding: '4px 8px', borderRadius: '4px',
                background: 'rgba(128,128,128,.12)', fontFamily: 'monospace',
              },
            }, 'sudo apt install storcli  # 或解压官方包后运行 ./install.sh')),
        )
      }

      if (!raid) {
        return h(CollapsiblePanel, { id: 'raid', title: t('raidTitle'), t },
          h('div', { style: { ...S.small, marginTop: 0 } }, t('raidNoData')))
      }

      const vds = raid.vds || []
      const vd = vds[0]
      const bad = (raid.vds || []).filter((v) => v.state && v.state !== 'Optimal')
      const pd = raid.physical || {}
      // 有工具、有控制器，但一条虚拟盘/物理盘都没解析出来 → 读失败，不是「正常」。
      // 实测踩到过：storcli 无法创建 /dev/megaraid_sas_ioctl_node 时
      // 输出 "Number of Controllers = 0"，解析结果全空，卡片却显示绿色「正常」。
      const empty = (raid.vds || []).length === 0 && (pd.total || 0) === 0
      const okState = !empty && bad.length === 0 && (pd.failed || 0) === 0

      const cell = (label, value, tone) => h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
        h('div', { style: { ...S.small, opacity: 0.6 } }, label),
        h('div', { style: { fontSize: '13px', fontWeight: 600, color: tone } }, value))

      return h(CollapsiblePanel, {
        id: 'raid',
        title: t('raidTitle'),
        t,
        actions: h('span', {
          style: {
            fontSize: '11px', padding: '1px 8px', borderRadius: '4px',
            background: empty ? 'rgba(192,127,24,.15)'
              : okState ? 'rgba(34,197,94,.15)' : 'rgba(214,69,69,.15)',
            color: empty ? '#c07f18' : okState ? '#22c55e' : '#d64545', fontWeight: 600,
          },
        }, empty ? t('raidUnknown') : okState ? t('raidHealthy') : t('raidDegraded')),
      },
        empty
          ? h('div', { style: S.notice }, t('raidUnreadable'))
          : null,
        empty && installer
          ? h('code', {
            style: {
              ...S.small, display: 'block', marginTop: 0, padding: '6px 8px',
              borderRadius: '4px', background: 'rgba(128,128,128,.12)',
              fontFamily: 'monospace', whiteSpace: 'pre-wrap', wordBreak: 'break-all',
            },
          }, `sudo ${installer}`)
          : null,
        h('div', { style: { display: 'flex', gap: '24px', flexWrap: 'wrap' } },
          cell(t('raidControllerLabel'), raid.controller || probe?.controller),
          cell(t('raidVd'),
            // mdadm 可能有多组阵列，逐个列出「名称 状态」
            vds.length === 0 ? '—'
              : vds.map((v) => {
                const label = RAID_STATE_LABEL[v.state] ? t(RAID_STATE_LABEL[v.state]) : (v.state || '—')
                return v.name ? `${v.name} ${label}` : label
              }).join(' · '),
            bad.length ? '#d64545' : undefined),
          cell(t('raidPd'),
            `${pd.online ?? '—'} / ${pd.total ?? '—'}`,
            (pd.failed || 0) > 0 ? '#d64545' : undefined),
          pd.rebuild_pct !== null && pd.rebuild_pct !== undefined
            ? cell(t('raidRebuild'), `${pd.rebuild_pct}%`, '#c07f18') : null,
          // 电池三态：没有电池是正常情况（很多卡不带 BBU），不该染成告警色
          raid.bbu_state
            ? cell(t('raidBbu'),
              raid.bbu_state === 'absent' ? t('raidBbuNone')
                : raid.bbu_state === 'ok' ? t('raidBbuOk') : raid.bbu,
              raid.bbu_state === 'problem' ? '#c07f18' : undefined)
            : null,
          raid.temp_c !== null && raid.temp_c !== undefined
            ? cell(t('raidTemp'), `${raid.temp_c}°C`, raid.temp_c >= 60 ? '#c07f18' : undefined) : null,
        ),
      )
    }


    /**
     * 磁盘卡片：合并成一张，与 CPU/内存/网络并列。
     *
     * 不罗列每个挂载点——一台机器可能挂十几个目录，全铺出来会把首屏撑爆。
     * 只显示「最满的那一块」作为代表，详情里给出用了多少块盘、最低余量。
     * 阈值判定仍然是逐挂载点的（归因里能点出具体目录），这里只做概览。
     */
    function DiskCard({ disks, t }) {
      const valid = (disks || []).filter((d) => d.used_pct !== null && d.used_pct !== undefined)
      if (valid.length === 0) {
        return h(Card, { label: t('disk'), value: '—', detail: t('diskNone') })
      }

      // 按块设备去重：/、/tmp、/var/tmp 往往是同一个分区（/dev/nvme0n1p2），
      // 直接求和会把同一块盘算好几遍，总容量严重虚高（本机实测 51.9T vs 实际 33T）。
      // 同一块盘有多个挂载点时，只保留路径最短的那个（通常就是根挂载点）。
      // 小的辅助分区（EFI、<1 GiB）不计入「几块盘」的计数，但仍参与容量合计。
      const byDev = new Map()
      for (const d of valid) {
        const key = d.block_dev || d.dev || d.mount
        const prev = byDev.get(key)
        if (!prev || d.mount.length < prev.mount.length) byDev.set(key, d)
      }
      const uniq = [...byDev.values()]
      const major = uniq.filter((d) => !d.minor)

      // 合计口径：所有不同块设备的已用 / 总容量
      const totalBytes = uniq.reduce((a, d) => a + (d.total_bytes || 0), 0)
      const usedBytes = uniq.reduce((a, d) => a + (d.used_bytes || 0), 0)
      const availBytes = uniq.reduce((a, d) => a + (d.avail_bytes || 0), 0)
      const usedPct = totalBytes > 0 ? (usedBytes / totalBytes) * 100 : 0

      // inode 取所有挂载点里最紧的那个
      const inodeMax = valid
        .filter((d) => d.inode_pct !== null && d.inode_pct !== undefined)
        .reduce((a, d) => Math.max(a, d.inode_pct), 0)

      // 单盘时不需要再单列每块盘；多盘时每块盘各有自己的小卡片，
      // 因此总量卡不再额外显示「最满单盘」一行。
      const single = major.length <= 1

      const human = (bytes) => {
        const g = bytes / 2 ** 30
        return g >= 1024 ? `${(g / 1024).toFixed(1)} TiB` : `${g.toFixed(0)} GiB`
      }
      const inodeText = inodeMax ? fmt(inodeMax, 1) : '—'
      // 单盘：只显示总量与余量；inode 低值（如 1.4%）是噪音，
      // 只有 inode 紧张（>=50%）才追加，避免卡片里出现重复信息。
      const detailText = single
        ? t('diskDetailSingle', {
          used: human(usedBytes),
          total: human(totalBytes),
          free: human(availBytes),
        }) + (inodeMax >= 50 ? ` · inode ${inodeText}%` : '')
        : t('diskDetail', {
          n: major.length,
          used: human(usedBytes),
          total: human(totalBytes),
          free: human(availBytes),
          inode: inodeText,
        })

      return h(Card, {
        label: t('disk'),
        value: fmt(usedPct, 1),
        unit: '%',
        pct: usedPct,
        tone: usedPct > 85 ? '#d64545' : usedPct > 70 ? '#c07f18' : undefined,
        detail: detailText,
      })
    }

    /** 一张排行表；外框与标题由调用方的卡片负责。 */
    /**
     * 排行表：服务名、类型、PID、数值、占比。
     *
     * 占比 = 该项数值 / 本表所有项数值之和，用进度条 + 百分比显示，
     * 一眼能看出「是不是这一项独大」。PID 只列前几个，多进程服务显示 +N。
     */
    /**
     * 可折叠的卡片外壳。
     *
     * 资源占用 TOP / 告警事件 / 阈值设置 / 基线采集都用它，
     * 保证四个卡片的收起展开按钮位置、样式、持久化行为一致。
     *
     * 标题行只有「标题 + 按钮」，窄屏上不会把按钮顶出去。
     * 任何进度或说明都放进 children，随卡片一起收起。
     */
    function CollapsiblePanel({ id, title, t, children, defaultOpen = true, actions }) {
      const storageKey = 'dsh-multi-server-monitor.panel.' + id
      const [open, setOpen] = React.useState(() => {
        try {
          const saved = localStorage.getItem(storageKey)
          return saved === null ? defaultOpen : saved === '1'
        } catch {
          return defaultOpen
        }
      })
      const toggle = () => {
        setOpen((v) => {
          const next = !v
          try { localStorage.setItem(storageKey, next ? '1' : '0') } catch { /* 隐私模式下忽略 */ }
          return next
        })
      }
      return h('div', { style: S.panel },
        h('div', {
          style: { ...S.panelHeader, cursor: 'pointer', flexWrap: actions ? 'wrap' : 'nowrap' },
          onClick: toggle,
        },
          h('div', { style: S.sectionTitle }, title),
          actions
            ? h('div', {
              style: { marginLeft: 'auto', display: 'flex', gap: '4px', alignItems: 'center', flexWrap: 'wrap' },
              onClick: (e) => e.stopPropagation(),
            }, actions)
            : null,
          h('button', {
            style: {
              ...S.btn, marginLeft: actions ? '8px' : 'auto', padding: '2px 10px',
              fontSize: '11px', flexShrink: 0,
              display: 'inline-flex', alignItems: 'center', lineHeight: 1,
            },
            onClick: (e) => { e.stopPropagation(); toggle() },
            title: open ? t('collapse') : t('expand'),
          },
            // 圆点用 CSS 画，不用「●」字符：字符的字形大小随字体变，
            // 在深色主题或不同系统上会显得过大过粗。
            h('span', {
              style: {
                display: 'inline-block', width: '7px', height: '7px',
                borderRadius: '50%', marginRight: '5px', flexShrink: 0,
                background: open ? 'currentColor' : 'transparent',
                border: open ? 'none' : '1.5px solid currentColor',
                opacity: open ? 0.85 : 0.55,
                verticalAlign: 'middle',
              },
            }),
            open ? t('collapse') : t('expand')),
        ),
        open ? children : null,
      )
    }

    function UnitTable({ rows, valueFn, valueOf, total, t }) {
      if (!rows || rows.length === 0) return null

      // 分母由调用方传入（全机总量），这样占比的含义是「占整台机器的多少」，
      // 而不是「占这张表里的多少」。
      // 表头与内容必须同对齐：数值列与 Usage 列右对齐，
      // 否则表头贴左、数字贴右，看起来就是「标题和内容没对齐」。
      const thR = { ...S.th, textAlign: 'right' }
      return h('table', { style: S.table },
        h('thead', null, h('tr', null,
          h('th', { style: S.th }, t('service')),
          h('th', { style: S.th }, t('type')),
          h('th', { style: { ...S.th, width: '88px' }, title: t('pidHint') }, 'PID'),
          h('th', { style: { ...thR, width: '96px' } }, t('value')),
          h('th', { style: { ...thR, width: '72px' } }, t('share')),
        )),
        h('tbody', null, rows.map((u, i) => {
          const v = Number(valueOf(u)) || 0
          const pct = total > 0 ? (v / total) * 100 : 0
          // 只显示主进程 PID，其余折叠成 +N。
          // 一个服务/容器本来就是一串父子进程，列一串数字对用户没有用：
          // 真要干预时只能用最顶层那个。
          const pids = u.pids || []
          const mainPid = u.main_pid ?? (pids.length > 0 ? pids[0] : null)
          const extra = pids.length > 1 ? pids.length - 1 : 0
          const pidText = mainPid === null
            ? '—'
            : String(mainPid) + (extra > 0 ? ` +${extra}` : '')
          return h('tr', { key: i },
            h('td', { style: S.td }, u.name, u.image ? h('div', { style: S.mono }, u.image) : null),
            h('td', { style: S.td }, u.type),
            h('td', { style: { ...S.td, ...S.mono, opacity: 0.75, width: '88px' } }, pidText),
            h('td', { style: { ...S.td, textAlign: 'right', width: '96px' } }, valueFn(u)),
            h('td', { style: { ...S.td, textAlign: 'right', opacity: 0.8, width: '72px' } },
              pct >= 10 ? pct.toFixed(1) + '%' : pct.toFixed(2) + '%'),
          )
        })),
      )
    }

    /** 资源占用排行：三张表合成一张卡片。 */
    function TopPanel({ rec, t }) {
      const cpuRows = rec.attr?.cpu_units || []
      const memRows = rec.attr?.mem_units || []
      const gpuRows = rec.attr?.gpu_units || []
      if (cpuRows.length === 0 && memRows.length === 0 && gpuRows.length === 0) return null

      // 全机总量：占比的含义是「占整台机器的多少」
      const ncpu = Number(rec.ncpu) || 0
      const memTotal = Number(rec.mem?.total) || 0
      const gpuTotal = (rec.gpu || []).reduce((a, g) => a + (Number(g.mem_total_mb) || 0), 0)

      // 三组用分割线隔开，每组 = 小标题 + 表格。
      // 小标题与表格必须一起返回：早期版本只返回了标题，表格被丢掉，页面上只剩标题。
      const groups = [
        ['topCpu', cpuRows, (u) => `${fmt(u.cpu_cores, 2)} ${t('cores')}`, (u) => u.cpu_cores, ncpu],
        ['topMem', memRows, (u) => `${fmt((u.mem_bytes || 0) / 2 ** 30, 1)} GiB`, (u) => u.mem_bytes, memTotal],
        ['topGpu', gpuRows, (u) => `${fmt((u.gpu_mem_mb || 0) / 1024, 1)} GiB`, (u) => u.gpu_mem_mb, gpuTotal],
      ].filter(([, rows]) => rows.length > 0)

      const children = []
      groups.forEach(([label, rows, valueFn, valueOf, total], i) => {
        // 第一组之前不加线，之后每组前加一条
        if (i > 0) children.push(h('div', { key: `hr-${label}`, style: S.divider }))
        children.push(h('div', { key: label, style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
          // 小标题写明占比口径：分母是整机总量，不是表内各项之和
          h('div', { style: S.subTitle }, `${t(label)} · ${t('ofHost')}`),
          // 表格包滚动容器：窄屏时横向滚动，不撑破卡片
          h('div', { style: S.tableWrap }, h(UnitTable, { rows, valueFn, valueOf, total, t })),
        ))
      })

      return h(CollapsiblePanel, { id: 'top', title: t('topTitle'), t }, children)
    }

    function TargetPicker({ targets, available, current, onSave, t }) {
      const [sel, setSel] = React.useState(current || '')
      const [status, setStatus] = React.useState('')
      React.useEffect(() => { setSel(current || '') }, [current])

      if (!available) {
        return h(CollapsiblePanel, { id: 'target', title: t('target'), t },
          h('div', { style: S.notice }, t('noTargets')),
        )
      }
      return h(CollapsiblePanel, { id: 'target', title: t('target'), t },
        h('div', { style: S.small }, t('targetHint')),
        h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
          h('select', {
            style: S.select,
            value: sel,
            onChange: (e) => { setSel(e.target.value); setStatus('') },
          },
          h('option', { value: '' }, '—'),
          targets.map((x) => h('option', {
            key: `${x.botId}:${x.targetId}`,
            value: `${x.botId}|${x.targetId}`,
          }, `${x.name || x.targetId}  (${x.channel})`)),
          ),
          h('button', {
            style: S.btn,
            onClick: async () => {
              const [botId, targetId] = sel ? sel.split('|') : ['', '']
              try {
                await onSave(botId, targetId)
                setStatus(t('targetSaved'))
              } catch (e) {
                setStatus(t('targetFailed', { reason: String(e?.message ?? e) }))
              }
            },
          }, t('save')),
          status ? h('span', { style: S.small }, status) : null,
        ),
      )
    }

    // ------------------------------------------------------------------
    // P0 基线：展示推荐阈值，用户确认后才应用
    // ------------------------------------------------------------------

    /**
     * 基线提示条。
     *
     * 基线未满 24 小时时只显示进度；满了才显示推荐值与应用按钮。
     * 绝不自动应用——用户不知道阈值什么时候变的，出问题时对不上号。
     */
    function BaselineBanner({ t, host, onApplied }) {
      const [data, setData] = React.useState(null)
      const [status, setStatus] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [confirmRestart, setConfirmRestart] = React.useState(false)
      // 本次会话里已经应用过的指标，用于把行标成「✓ 已应用」。
      // 从后端 appliedKeys 初始化，重新采集后由后端清空。
      const [appliedKeys, setAppliedKeys] = React.useState(new Set())

      // 基线按主机独立：切换主机必须重新拉取，否则会看到上一台的进度
      const q = host ? `?host=${encodeURIComponent(host)}` : ''
      const load = React.useCallback(async () => {
        try {
          const r = await fetch(API + '/baseline' + q, { credentials: 'same-origin' })
          const d = await r.json()
          setData(d)
          if (Array.isArray(d?.appliedKeys)) setAppliedKeys(new Set(d.appliedKeys))
        } catch {
          // 读不到保持原样
        }
      }, [q])

      React.useEffect(() => { load() }, [load])

      const call = async (path, body) => {
        setBusy(true)
        try {
          const r = await fetch(API + path + q, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body || {}),
          })
          const d = await r.json()
          if (!r.ok) throw new Error(d?.error || ('HTTP ' + r.status))
          await load()
          onApplied && onApplied()
          return d
        } finally {
          setBusy(false)
        }
      }

      if (!data) return null

      // 接口返回 { startAt, status, result, appliedAt, appliedKeys }。
      // result 里是 computeBaseline 的统计与推荐。
      const state = data.status || 'collecting'
      const res = data.result || {}
      // 与「阈值设置」共用同一顺序，两处行序一致
      const recMap = res.recommendations || {}
      const recs = sortByMetricOrder(Object.keys(recMap)).map((k) => [k, recMap[k]])
      const changed = recs.filter(([, v]) => v.changed)

      const apply = async (keys) => {
        setStatus('')
        try {
          const d = await call('/baseline/apply', { keys })
          // 只更新累积集合，不弹一次性提示——标题会实时显示 N/总数，
          // 行内标记也一起变绿，两者同源就不会对不上。
          setAppliedKeys((prev) => new Set([...prev, ...(d.applied || [])]))
        } catch (e) {
          // 失败必须说清楚，这是异常状态，不能静默
          setStatus(t('baselineFailed', { msg: String(e?.message ?? e) }))
        }
      }

      const doRestart = async () => {
        setConfirmRestart(false)
        setStatus(t('baselineRestarting'))
        try {
          await call('/baseline/restart')
          setStatus('')
        } catch (e) {
          setStatus(t('baselineFailed', { msg: String(e?.message ?? e) }))
        }
      }

      // 重新采集会丢掉当前进度，必须二次确认：
      // 第一次点击只进入确认态，第二次才真正执行。
      const restartBtn = confirmRestart
        ? h('span', { style: { display: 'inline-flex', gap: '6px' } },
          h('button', {
            style: { ...S.btn, padding: '3px 10px', borderColor: '#d64545', color: '#d64545', fontWeight: 600 },
            disabled: busy,
            onClick: doRestart,
          }, t('baselineRestartConfirm')),
          h('button', {
            style: { ...S.btn, padding: '3px 10px' },
            onClick: () => setConfirmRestart(false),
          }, t('cancel')))
        : h('button', {
          style: { ...S.btn, padding: '3px 10px' },
          disabled: busy,
          onClick: () => setConfirmRestart(true),
        }, t('baselineRestart'))

      // dismissed：只留一行入口，点一下重新开始采集
      if (state === 'dismissed') {
        return h('div', {
          style: { ...S.small, cursor: 'pointer', opacity: 0.6, display: 'flex', gap: '6px', alignItems: 'center' },
          onClick: () => setConfirmRestart(true),
        }, t('baselineDismissed'), h('span', { style: { textDecoration: 'underline' } }, t('baselineRestart')))
      }

      // applied：已应用摘要
      if (state === 'applied') {
        const when = data.appliedAt
          ? new Date(data.appliedAt).toLocaleString('zh-CN', {
            month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
          })
          : '—'
        return h(CollapsiblePanel, {
          id: 'baseline',
          title: t('baselineAppliedTitle'),
          t,
        },
          h('div', { style: S.small }, t('baselineAppliedAt', {
            when,
            n: appliedKeys.size || (data.appliedKeys || []).length,
          })),
          h('div', { style: { display: 'flex', gap: '8px' } }, restartBtn),
          status ? h('div', { style: S.small }, status) : null,
        )
      }

      // collecting：进度条 + 剩余时间
      if (state === 'collecting' || !res.ready) {
        const pct = res.progress_pct ?? 0
        const spanH = res.span_hours ?? 0
        const needH = res.min_hours ?? 24
        const remainH = Math.max(0, needH - spanH)
        const endAt = res.end_at ? new Date(res.end_at) : null
        const eta = endAt
          ? endAt.toLocaleString('zh-CN', {
            month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
          })
          : '—'
        return h(CollapsiblePanel, {
          id: 'baseline',
          title: t('baselineCollecting'),
          t,
        },
          h('div', { style: S.small }, t('baselineProgress', {
            done: spanH.toFixed(1), total: needH, pct,
          })),
          h('div', { style: { ...S.bar, marginTop: 0, height: '6px' } },
            h('div', { style: S.barFill(pct) })),
          h('div', { style: S.small }, t('baselineSamples', {
            n: res.samples ?? 0,
            expect: res.expected_samples ?? 0,
            cov: res.coverage_pct ?? 0,
            // 门槛按这台机器的采集间隔推导，不是固定 720：
            // 180 秒间隔 24 小时只有 480 条，固定门槛会让它永远「样本不足」
            min: res.min_samples ?? 0,
            sec: res.actual_interval_seconds ?? 0,
          })),
          remainH > 0 ? h('div', { style: S.small }, t('baselineEta', { h: remainH.toFixed(1), eta })) : null,
          res.reason && remainH <= 0 ? h('div', { style: S.notice }, res.reason) : null,
          // 采集过程中始终给一个出口：用户可能换了机器负载模式，想重来一次。
          // 之前只在「覆盖率不足」时显示，正常采集时想重来只能等满 24 小时。
          h('div', { style: { display: 'flex', gap: '8px', marginTop: '4px', alignItems: 'center' } },
            restartBtn,
            confirmRestart
              ? h('span', { style: S.small }, t('baselineRestartWarn'))
              : null),
          status ? h('div', { style: S.small }, status) : null,
        )
      }

      // ready：推荐对比表
      // 中断过就在标题下加一行提示：推荐值仍然可用，只是来自中断前的数据
      const stale = data?.stale || null
      const staleHours = stale?.max_gap_ms ? Math.round(stale.max_gap_ms / 3600000) : null
      return h(CollapsiblePanel, {
        id: 'baseline',
        title: t('baselineReady'),
        t,
      },
        // 进度摘要放在可折叠内容里：收起后只保留标题与展开按钮。
        // 它与行内绿色标记同源（都读 appliedKeys），刷新后从后端恢复。
        h('div', { style: S.small }, t('baselineProgressApplied', {
          applied: appliedKeys.size,
          total: recs.length,
          changed: changed.length,
        })),
        stale
          ? h('div', { style: { ...S.small, color: '#c07f18', marginBottom: '6px' } },
            t('baselineStale', { hours: staleHours ?? '?' }))
          : null,
        h('div', { style: S.tableWrap }, h('table', { style: S.table },
          h('thead', null, h('tr', null,
            // 每列都不换行：手机窄屏上「CPU 使用率」会被拆成两行，
            // 「应用」按钮同样会被拆。表格整体横向滚动，不靠换行腾空间。
            h('th', { style: { ...S.th, whiteSpace: 'nowrap' } }, '指标'),
            h('th', { style: { ...S.th, whiteSpace: 'nowrap' } }, '基线 P95'),
            h('th', { style: { ...S.th, whiteSpace: 'nowrap' } }, '基线峰值'),
            h('th', { style: { ...S.th, whiteSpace: 'nowrap' } }, '当前 warn/crit'),
            h('th', { style: { ...S.th, whiteSpace: 'nowrap' } }, '建议 warn/crit'),
            h('th', { style: { ...S.th, textAlign: 'center', whiteSpace: 'nowrap', width: '72px' } }, t('baselineActionCol')),
          )),
          h('tbody', null, recs.map(([k, v]) => h('tr', { key: k },
            h('td', { style: { ...S.td, whiteSpace: 'nowrap' } },
              v.label,
              v.changed ? h('span', {
                style: { marginLeft: '6px', fontSize: '10px', color: '#c07f18' },
              }, '●') : null,
            ),
            h('td', { style: { ...S.td, whiteSpace: 'nowrap' } }, v.stats.p95 === null ? '—' : v.stats.p95 + (v.unit || '')),
            h('td', { style: { ...S.td, whiteSpace: 'nowrap' } }, v.stats.max === null ? '—' : v.stats.max + (v.unit || '')),
            h('td', { style: { ...S.td, opacity: 0.55, whiteSpace: 'nowrap' } },
              (v.current.warn ?? '—') + ' / ' + (v.current.crit ?? '—')),
            h('td', { style: { ...S.td, fontWeight: 600, whiteSpace: 'nowrap' } }, v.warn + ' / ' + v.crit),
            h('td', { style: { ...S.td, textAlign: 'center', whiteSpace: 'nowrap' } },
              // 单项应用：只写这一项的阈值，不改变基线状态，
              // 用户可以逐项确认，像审阅清单一样。
              appliedKeys.has(k)
                ? h('span', { style: { fontSize: '11px', color: '#10b981', whiteSpace: 'nowrap' } }, t('baselineRowApplied'))
                : h('button', {
                  style: { ...S.btn, padding: '1px 8px', fontSize: '11px', whiteSpace: 'nowrap' },
                  disabled: busy,
                  onClick: () => apply([k]),
                }, t('baselineApplyOne'))),
          ))),
        )),
        h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
          // 只保留一个应用按钮。原先的「应用 N 项变更」与「全部应用」在
          // 所有指标都有变化时完全等价；有指标没变化时，应用它的推荐值
          // 也只是写回原值，等于没操作——两个按钮没有实际区别。
          // 表格里用 ● 标出会变化的项，用户仍能看出影响范围。
          h('button', { style: S.btn, disabled: busy, onClick: () => apply(recs.map(([k]) => k)) },
            t('baselineApply', { n: recs.length, changed: changed.length })),
          restartBtn,
          status ? h('span', { style: S.small }, status) : null,
        ),
        h('div', { style: S.small }, t('baselineHint')),
      )
    }

    // ------------------------------------------------------------------
    // 告警策略编辑
    // ------------------------------------------------------------------

    function PolicyEditor({ policy, onSave, t }) {
      const [draft, setDraft] = React.useState(policy || {})
      const [status, setStatus] = React.useState('')
      const dirtyRef = React.useRef(false)
      const lastServerRef = React.useRef(JSON.stringify(policy || {}))
      React.useEffect(() => {
        const incoming = JSON.stringify(policy || {})
        // 后台每 30 秒会刷新 summary；有未保存修改时不能用服务端值覆盖草稿。
        if (dirtyRef.current) return
        if (incoming !== lastServerRef.current) {
          lastServerRef.current = incoming
          setDraft(policy || {})
        }
      }, [policy])

      const set = (k, v) => {
        dirtyRef.current = true
        setDraft((d) => ({ ...d, [k]: v }))
        setStatus('')
      }

      const field = (key, label, hint, opts = {}) => h('div', {
        style: { display: 'flex', flexDirection: 'column', gap: '3px' },
      },
      h('label', { style: { fontSize: '12px', opacity: 0.7 } }, label),
      h('input', {
        type: 'number',
        min: opts.min ?? 0,
        max: opts.max ?? 10000,
        step: opts.step ?? 1,
        style: { ...S.input, width: '96px' },
        value: draft[key] ?? '',
        onChange: (e) => set(key, e.target.value === '' ? '' : Number(e.target.value)),
      }),
      hint ? h('span', { style: { fontSize: '11px', opacity: 0.5 } }, hint) : null,
      )

      return h(CollapsiblePanel, { id: 'policy', title: t('policy'), t },
        h('div', { style: S.small }, t('policyHint')),
        h('div', { style: { display: 'flex', gap: '18px', flexWrap: 'wrap', alignItems: 'flex-start' } },
          field('dailyLimit', t('policyDailyLimit'), t('policyDailyLimitHint'), { min: 0, max: 1000 }),
          field('cooldownMinutes', t('policyCooldown'), t('policyCooldownHint'), { min: 0, max: 10080 }),
          field('forSamples', t('policyForSamples'), t('policyForSamplesHint'), { min: 1, max: 1440 }),
          field('hysteresisPct', t('policyHysteresis'), t('policyHysteresisHint'), { min: 0, max: 50 }),
          h('label', {
            style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', marginTop: '20px' },
          },
          h('input', {
            type: 'checkbox',
            checked: Boolean(draft.notifyRecovery),
            onChange: (e) => set('notifyRecovery', e.target.checked),
          }),
          t('policyRecovery'),
          ),
        ),
        h('div', { style: { display: 'flex', gap: '10px', alignItems: 'center' } },
          h('button', {
            style: S.btn,
            onClick: async () => {
              setStatus(t('saving'))
              try {
                const saved = await onSave(draft)
                dirtyRef.current = false
                if (saved) {
                  lastServerRef.current = JSON.stringify(saved)
                  setDraft(saved)
                }
                setStatus(t('saved'))
              } catch (e) {
                setStatus(t('saveFailed', { reason: String(e?.message ?? e) }))
              }
            },
          }, t('save')),
          status ? h('span', { style: S.small }, status) : null,
        ),
      )
    }

    function ThresholdEditor({ thresholds, onSave, t, intervalSec, note, host }) {
      const [draft, setDraft] = React.useState(thresholds || {})
      const [status, setStatus] = React.useState('')
      const dirtyRef = React.useRef(false)
      const hostRef = React.useRef(host)
      const lastServerRef = React.useRef(JSON.stringify(thresholds || {}))
      React.useEffect(() => {
        const incoming = JSON.stringify(thresholds || {})
        if (hostRef.current !== host) {
          // 切换主机是明确的上下文变化：丢弃旧主机草稿，载入新主机阈值。
          hostRef.current = host
          dirtyRef.current = false
          lastServerRef.current = incoming
          setDraft(thresholds || {})
          setStatus('')
          return
        }
        // 后台每 30 秒刷新 summary 会带来新的 thresholds 对象引用，
        // 不能因此覆盖用户尚未保存的输入。
        if (dirtyRef.current) return
        if (incoming !== lastServerRef.current) {
          lastServerRef.current = incoming
          setDraft(thresholds || {})
        }
      }, [thresholds, host])

      const set = (k, field, v) => {
        dirtyRef.current = true
        setDraft((d) => ({
          ...d,
          [k]: field === 'record_only'
            ? { ...d[k], record_only: Boolean(v) }
            : { ...d[k], [field]: v === '' ? null : Number(v) },
        }))
        setStatus('')
      }

      return h(CollapsiblePanel, {
        id: 'thresholds',
        title: t('thresholds'),
        t,
        // 默认收起：17 行阈值表很长
        defaultOpen: false,
      },
        h('div', { style: S.small }, t('thresholdsHint', { sec: intervalSec })),
        // 首次安装时阈值是按机器规格估算的，不是实测值
        note ? h('div', { style: { ...S.small, color: '#c07f18' } }, t('thresholdsAdaptive', { note })) : null,
        h('div', { style: S.tableWrap }, h('table', { style: S.table },
          h('thead', null, h('tr', null,
            h('th', { style: { ...S.th, whiteSpace: 'nowrap' } }, '指标'),
            h('th', { style: { ...S.th, whiteSpace: 'nowrap' } }, t('warn')),
            h('th', { style: { ...S.th, whiteSpace: 'nowrap' } }, t('crit')),
            h('th', { style: { ...S.th, whiteSpace: 'nowrap' } }, t('recordOnly')),
          )),
          h('tbody', null, (() => {
            // 用闭包里的游标判断「当前行是否是 RAID 组的第一行」
            let prevKey = null
            return sortByMetricOrder(Object.keys(draft)).flatMap((k) => {
            // RAID 组前插一行小标题，说明「没检测到阵列时这些值不起作用」
            const rows = []
            if (isRaidKey(k) && !isRaidKey(prevKey)) {
              rows.push(h('tr', { key: 'raid-group' },
                h('td', {
                  colSpan: 4,
                  style: { ...S.td, opacity: 0.6, fontSize: '11px', paddingTop: '10px' },
                }, t('thresholdsRaidGroup'))))
            }
            prevKey = k
            rows.push(h('tr', { key: k },
            h('td', { style: { ...S.td, whiteSpace: 'nowrap' } }, METRIC_LABELS[k] || k),
            h('td', { style: S.td }, h('input', {
              style: S.input, type: 'number', step: 'any',
              value: draft[k]?.warn ?? '',
              onChange: (e) => set(k, 'warn', e.target.value),
            })),
            h('td', { style: S.td }, h('input', {
              style: S.input, type: 'number', step: 'any',
              value: draft[k]?.crit ?? '',
              onChange: (e) => set(k, 'crit', e.target.value),
            })),
            h('td', { style: S.td }, h('input', {
              type: 'checkbox',
              checked: Boolean(draft[k]?.record_only),
              title: t('recordOnly'),
              onChange: (e) => set(k, 'record_only', e.target.checked),
            })),
            ))
            return rows
            })
          })()),
        )),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px' } },
          h('button', {
            style: S.btn,
            onClick: async () => {
              setStatus(t('saving'))
              try {
                const saved = await onSave(draft)
                dirtyRef.current = false
                if (saved) {
                  lastServerRef.current = JSON.stringify(saved)
                  setDraft(saved)
                }
                setStatus(t('saved'))
              } catch (e) {
                setStatus(t('saveFailed', { reason: String(e?.message ?? e) }))
              }
            },
          }, t('save')),
          status ? h('span', { style: S.small }, status) : null,
        ),
      )
    }

    // ------------------------------------------------------------------
    // 多机：主机切换器 + 主机总览 + 添加主机表单
    // ------------------------------------------------------------------

    const STATUS_STYLE = {
      ok: { dot: '#22c55e', label: 'statusOk' },
      down: { dot: '#ef4444', label: 'statusDown' },
      pending: { dot: '#f59e0b', label: 'statusPending' },
      disabled: { dot: '#9ca3af', label: 'statusDisabled' },
    }

    /**
     * 主机切换器。
     *
     * 三个问题在这里一起解决：
     *   1. 选中态不明显 —— 原来只靠浅色背景和字重，看不出当前在看哪台。
     *      现在选中项用实心深色底 + 白字，未选中用描边。
     *   2. code 与 SSH 不在一行 —— 不同字号的文本基线不齐。
     *      把 SSH 做成同字号的小标签，并用 lineHeight 1 对齐。
     *   3. 「添加主机」混在主机列表里 —— 用分隔线与主机项分开。
     */
    function HostSwitcher({ hosts, current, onSelect, onAdd, t }) {
      const activeName = current || null
      return h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' } },
        (hosts || []).map((host) => {
          const st = STATUS_STYLE[host.status] || STATUS_STYLE.pending
          const active = host.name === activeName
          return h('button', {
            key: host.name,
            style: {
              ...S.btn,
              display: 'inline-flex', alignItems: 'center', gap: '6px',
              whiteSpace: 'nowrap', flexWrap: 'nowrap',
              lineHeight: 1,
              padding: '6px 12px',
              // 选中：实心深色底 + 白字；未选中：普通描边
              background: active ? 'var(--dsw-alias-bg-inverse, #1f2937)' : 'transparent',
              color: active ? '#fff' : 'inherit',
              borderColor: active ? 'transparent' : 'var(--dsw-alias-border-subtle, rgba(128,128,128,.3))',
              fontWeight: active ? 600 : 400,
              opacity: host.enabled ? 1 : 0.5,
              cursor: 'pointer',
            },
            onClick: () => onSelect(host.name),
            title: host.error || '',
            'aria-pressed': active ? 'true' : 'false',
          },
            h('span', {
              style: {
                width: '8px', height: '8px', borderRadius: '50%',
                background: st.dot, flexShrink: 0, display: 'inline-block',
              },
            }),
            h('span', { style: { whiteSpace: 'nowrap', lineHeight: 1 } }, host.label || host.name),
            host.kind === 'ssh'
              // 与主机名同字号，靠 lineHeight 对齐；用半透明底色做成标签而不是小字
              ? h('span', {
                style: {
                  fontSize: '11px', lineHeight: 1, padding: '1px 5px', borderRadius: '4px',
                  background: active ? 'rgba(255,255,255,.22)' : 'rgba(128,128,128,.16)',
                  whiteSpace: 'nowrap', display: 'inline-block',
                },
              }, 'SSH')
              : null,
          )
        }),
        h('span', {
          style: {
            width: '1px', height: '20px', margin: '0 4px', flexShrink: 0,
            background: 'var(--dsw-alias-border-subtle, rgba(128,128,128,.3))',
          },
        }),
        h('button', {
          style: { ...S.btn, lineHeight: 1, padding: '6px 12px', whiteSpace: 'nowrap' },
          onClick: onAdd,
        }, t('hostAdd')),
      )
    }

    /** 一屏看全部主机。点一行即切换过去。 */
    function HostOverview({ hosts, current, onSelect, onManage, onEdit, pendingRemove, onConfirmRemove, onCancelRemove, t }) {
      const rows = hosts || []
      return h(CollapsiblePanel, { id: 'hosts', title: t('hostOverview'), t },
        h('div', { style: S.tableWrap }, h('table', { style: S.table },
          h('thead', null, h('tr', null,
            h('th', { style: S.th }, t('hostName')),
            h('th', { style: S.th }, t('hostStatus')),
            h('th', { style: { ...S.th, textAlign: 'right' } }, 'CPU'),
            h('th', { style: { ...S.th, textAlign: 'right' } }, 'GPU'),
            h('th', { style: { ...S.th, textAlign: 'right' } }, t('mem')),
            h('th', { style: { ...S.th, textAlign: 'right' } }, t('disk')),
            h('th', { style: { ...S.th, textAlign: 'right' } }, t('hostLastSeen')),
            h('th', { style: { ...S.th, textAlign: 'center', width: '120px' } }, t('actions')),
          )),
          h('tbody', null, rows.map((host) => {
            const st = STATUS_STYLE[host.status] || STATUS_STYLE.pending
            const m = host.metrics || {}
            const age = host.last_ok_at ? Math.round((Date.now() - host.last_ok_at) / 60000) : null
            return h('tr', {
              key: host.name,
              // 当前主机的行高亮：用半透明叠加而不是固定色。
              // 固定浅色（#f8fafc）在深色模式下会变成一条白底，文字看不见。
              style: {
                cursor: 'pointer',
                background: host.name === current ? 'rgba(128,128,128,.14)' : undefined,
              },
              onClick: () => onSelect(host.name),
            },
              h('td', { style: { ...S.td, whiteSpace: 'nowrap' } },
                (host.label || host.name) + (host.kind === 'ssh' ? ' · SSH' : ' · 本机')),
              h('td', { style: { ...S.td, whiteSpace: 'nowrap' } },
                h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
                  h('span', {
                    style: {
                      width: '8px', height: '8px', minWidth: '8px', minHeight: '8px',
                      borderRadius: '50%', background: st.dot,
                      // 不加 flexShrink 时，窄屏的 flex 容器会把它压成椭圆
                      flexShrink: 0, display: 'inline-block',
                    },
                  }),
                  t(st.label),
                  host.status === 'down' && host.error
                    ? h('span', { style: S.small, title: host.error }, ` · ${String(host.error).slice(0, 40)}`)
                    : null,
                )),
              h('td', { style: { ...S.td, textAlign: 'right', whiteSpace: 'nowrap' } }, m.cpu_util === null || m.cpu_util === undefined ? '—' : `${fmt(m.cpu_util, 1)}%`),
              // GPU 列只显示利用率；悬停给卡数与显存，避免再加一列把表挤爆
              h('td', {
                style: { ...S.td, textAlign: 'right', whiteSpace: 'nowrap' },
                title: m.gpu_count
                  ? `${m.gpu_count} 卡 · 显存 ${m.gpu_mem_pct === null || m.gpu_mem_pct === undefined ? '—' : fmt(m.gpu_mem_pct, 1) + '%'}`
                  : '无可用 GPU',
              }, m.gpu_util === null || m.gpu_util === undefined ? '—' : `${fmt(m.gpu_util, 0)}%`),
              h('td', { style: { ...S.td, textAlign: 'right', whiteSpace: 'nowrap' } }, m.mem_used_pct === null || m.mem_used_pct === undefined ? '—' : `${fmt(m.mem_used_pct, 1)}%`),
              // 磁盘用与实时概览卡相同的合计口径；最满的单盘放进悬停提示，
              // 避免两处数字对不上（曾出现总览 60%、概览 6%）
              h('td', {
                style: { ...S.td, textAlign: 'right', whiteSpace: 'nowrap' },
                title: m.disk_worst_pct === null || m.disk_worst_pct === undefined
                  ? ''
                  : `最满单盘 ${fmt(m.disk_worst_pct, 1)}%`,
              }, m.disk_used_pct === null || m.disk_used_pct === undefined ? '—' : `${fmt(m.disk_used_pct, 1)}%`),
              // 「最后采集」必须一行：窄屏时 "12" 和 "分钟前" 会被拆成两行
              h('td', { style: { ...S.td, textAlign: 'right', whiteSpace: 'nowrap' } },
                age === null ? '—' : age <= 0 ? t('justNow') : `${age} ${t('minutesAgo')}`),
              h('td', { style: { ...S.td, textAlign: 'center', whiteSpace: 'nowrap' } },
                h('span', { style: { display: 'inline-flex', gap: '4px', justifyContent: 'center' } },
                  h('button', {
                    style: { ...S.btn, padding: '2px 8px', fontSize: '12px' },
                    onClick: (e) => { e.stopPropagation(); onEdit(host) },
                  }, t('edit')),
                  host.kind === 'ssh'
                    ? h('button', {
                      style: { ...S.btn, padding: '2px 8px', fontSize: '12px' },
                      onClick: (e) => { e.stopPropagation(); onManage(host.name) },
                    }, t('remove'))
                    : null,
                )),
            )
          })),
        )),
        pendingRemove
          ? h(RemoveConfirm, {
            host: pendingRemove,
            onCancel: onCancelRemove,
            onConfirm: () => onConfirmRemove(pendingRemove.name),
            t,
          })
          : null,
      )
    }

    /**
     * 添加主机表单。
     *
     * 先「测试连接」再保存：连不上的配置存下来只会变成一条永远失败的记录，
     * 用户还要再回来删。服务端保存前也会再测一次。
     */
    /**
     * 添加或编辑主机。
     *
     * 传了 host 就是编辑模式：预填当前值，保存走 /hosts/update。
     * 「主机名」是目录名，只在添加时可填；编辑时改成「显示名」，
     * 因为它只影响面板，不动目录。
     */
    function HostForm({ onClose, onAdded, onSaved, editing, t }) {
      const isEdit = Boolean(editing)
      const [form, setForm] = React.useState(() => (isEdit
        ? {
          name: editing.name,
          label: editing.label || editing.name,
          host: editing.ssh?.host || '',
          port: editing.ssh?.port || 22,
          user: editing.ssh?.user || '',
          keyPath: editing.ssh?.keyPath || '',
          intervalSeconds: editing.interval_seconds || '',
          trafficQuota: editing.traffic?.quota || '',
          trafficDirection: editing.traffic?.direction || 'tx',
          trafficResetDay: editing.traffic?.resetDay || 1,
          trafficInterface: editing.traffic?.interface || '',
          spoolDir: editing.spool_dir || '/var/lib/dsh-monitor/spool',
          retentionDays: editing.retention_days || 7,
        }
        : {
          name: '', label: '', host: '', port: 22, user: '', keyPath: '~/.ssh/id_ed25519',
          intervalSeconds: '', trafficQuota: '', trafficDirection: 'tx',
          trafficResetDay: 1, trafficInterface: '',
          spoolDir: '/var/lib/dsh-monitor/spool',
          retentionDays: 7,
        }))
      const [testing, setTesting] = React.useState(false)
      const [saving, setSaving] = React.useState(false)
      const [msg, setMsg] = React.useState(null)

      const payload = () => (isEdit
        ? {
          name: editing.name,
          label: form.label.trim(),
          intervalSeconds: form.intervalSeconds === '' ? null : Number(form.intervalSeconds),
          traffic: {
            quota: form.trafficQuota.trim(),
            direction: form.trafficDirection,
            resetDay: Number(form.trafficResetDay) || 1,
            interface: form.trafficInterface.trim(),
          },
          ...(editing.kind === 'ssh'
            ? {
              spoolDir: form.spoolDir.trim(),
              retentionDays: Number(form.retentionDays) || 7,
              ssh: {
                host: form.host.trim(),
                port: Number(form.port) || 22,
                user: form.user.trim(),
                keyPath: form.keyPath.trim(),
              },
            }
            : {}),
        }
        : {
          name: form.name.trim(),
          label: form.label.trim() || form.name.trim(),
          intervalSeconds: form.intervalSeconds === '' ? null : Number(form.intervalSeconds),
          traffic: {
            quota: form.trafficQuota.trim(),
            direction: form.trafficDirection,
            resetDay: Number(form.trafficResetDay) || 1,
            interface: form.trafficInterface.trim(),
          },
          spoolDir: form.spoolDir.trim(),
          retentionDays: Number(form.retentionDays) || 7,
          ssh: {
            host: form.host.trim(),
            port: Number(form.port) || 22,
            user: form.user.trim(),
            keyPath: form.keyPath.trim(),
          },
        })

      const field = (label, key, extra = {}) => h('label', { style: { display: 'flex', flexDirection: 'column', gap: '4px', flex: '1 1 160px' } },
        h('span', { style: { ...S.small, marginTop: 0 } }, label),
        h('input', {
          style: S.input,
          value: form[key],
          onChange: (e) => setForm({ ...form, [key]: e.target.value }),
          ...extra,
        }),
      )

      const post = async (path) => {
        const r = await fetch(API + path, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload()),
        })
        return { ok: r.ok, data: await r.json().catch(() => ({})) }
      }

      return h('div', { style: { ...S.panel, gap: '12px', borderColor: 'var(--dsw-alias-border-strong, #94a3b8)' } },
        h('div', { style: S.panelHeader },
          h('div', { style: S.sectionTitle },
            isEdit ? `${t('hostEdit')}：${editing.label || editing.name}` : t('hostAdd')),
        ),
        h('div', { style: { display: 'flex', gap: '10px', flexWrap: 'wrap' } },
          // 添加时填主机名（决定目录名）；编辑时只能改显示名，目录名保持不动
          isEdit
            ? field(t('hostLabel'), 'label', { placeholder: editing.name })
            : field(t('hostName'), 'name', { placeholder: 'web01' }),
          isEdit && editing.kind === 'local'
            ? h('div', { style: { ...S.small, flex: '1 1 100%' } }, t('hostLocalNote'))
            : null,
          isEdit && editing.kind === 'local' ? null : field(t('hostAddress'), 'host', { placeholder: '10.0.0.5' }),
          isEdit && editing.kind === 'local' ? null : field(t('hostPort'), 'port', { type: 'number' }),
          isEdit && editing.kind === 'local' ? null : field(t('hostUser'), 'user', { placeholder: 'root' }),
          isEdit && editing.kind === 'local' ? null : field(t('hostKeyPath'), 'keyPath'),
          field(t('hostInterval'), 'intervalSeconds', { type: 'number', placeholder: '60' }),
        ),
        (!isEdit || editing.kind !== 'local')
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
            h('div', { style: { display: 'flex', gap: '10px', flexWrap: 'wrap' } },
              field(t('hostSpoolDir'), 'spoolDir', { placeholder: '/var/lib/dsh-monitor/spool' }),
              field(t('hostSpoolRetention'), 'retentionDays', { type: 'number', min: 1, max: 365 }),
            ),
            h('div', { style: { ...S.small, marginTop: 0 } }, t('hostSpoolHint')),
          )
          : null,
        isEdit && editing.kind === 'ssh' && editing.install_command
          ? h(RemoteCacheCommand, {
            host: editing.name,
            command: editing.install_command,
            t,
          })
          : null,
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
          h('div', { style: { display: 'flex', gap: '10px', flexWrap: 'wrap' } },
            field(t('hostTrafficQuota'), 'trafficQuota', { placeholder: '2TB' }),
            h('label', { style: { display: 'flex', flexDirection: 'column', gap: '4px', flex: '1 1 160px' } },
              h('span', { style: { ...S.small, marginTop: 0 } }, t('hostTrafficDirection')),
              h('select', {
                style: { ...S.select, maxWidth: 'none', width: '100%' },
                value: form.trafficDirection,
                onChange: (e) => setForm({ ...form, trafficDirection: e.target.value }),
              },
              h('option', { value: 'tx' }, t('trafficDirTx')),
              h('option', { value: 'rx' }, t('trafficDirRx')),
              h('option', { value: 'total' }, t('trafficDirTotal')),
              )),
            field(t('hostTrafficResetDay'), 'trafficResetDay', { type: 'number', min: 1, max: 30 }),
            field(t('hostTrafficInterface'), 'trafficInterface', { placeholder: 'auto' }),
          ),
          h('div', { style: { ...S.small, marginTop: 0 } },
            t('hostTrafficHint', { direction: t(trafficDirKey(form.trafficDirection, true)) })),
        ),
        h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
          h('button', {
            style: S.btn,
            disabled: testing || !form.host.trim(),
            onClick: async () => {
              setTesting(true)
              setMsg(null)
              try {
                const r = await post('/hosts/test')
                setMsg({ ok: r.ok, text: r.ok ? `${t('hostTestOk')}：${r.data.detail || ''}` : (r.data.error || `HTTP`) })
              } catch (e) {
                setMsg({ ok: false, text: String(e?.message || e) })
              }
              setTesting(false)
            },
          }, testing ? t('hostTesting') : t('hostTest')),
          h('button', {
            style: { ...S.btn, fontWeight: 600 },
            disabled: saving || (isEdit
              ? !form.label.trim()
              : (!form.name.trim() || !form.host.trim())),
            onClick: async () => {
              setSaving(true)
              setMsg(null)
              try {
                const r = await post(isEdit ? '/hosts/update' : '/hosts/add')
                if (!r.ok) {
                  setMsg({ ok: false, text: r.data.error || `HTTP` })
                } else if (isEdit) {
                  setMsg({ ok: true, text: t('hostUpdated') })
                  onSaved(editing.name, r.data)
                } else {
                  setMsg({ ok: true, text: `${t('hostAdded')}：${r.data.added}（${r.data.detail || ''}）` })
                  onAdded(r.data.added, r.data)
                }
              } catch (e) {
                setMsg({ ok: false, text: String(e?.message || e) })
              }
              setSaving(false)
            },
          }, saving ? t('saving') : t('save')),
          // 取消放在保存之后：主操作在左，次要操作在右
          h('button', { style: S.btn, onClick: onClose }, t('cancel')),
        ),
        msg ? h('div', { style: msg.ok ? S.ok : S.notice }, msg.text) : null,
        h('div', { style: { ...S.small, marginTop: 0, lineHeight: 1.4 } }, t('hostHint')),
      )
    }

    /** 添加/编辑远端主机成功后显示可复制的远端定时缓存安装命令。 */
    function RemoteCacheCommand({ host, command, t, onDismiss }) {
      const [copied, setCopied] = React.useState(false)
      const ref = React.useRef(null)
      const timer = React.useRef(null)
      React.useEffect(() => () => {
        if (timer.current) clearTimeout(timer.current)
      }, [])
      const selectText = () => {
        const el = ref.current
        if (!el) return
        try {
          const range = document.createRange()
          range.selectNodeContents(el)
          const sel = window.getSelection()
          if (sel) {
            sel.removeAllRanges()
            sel.addRange(range)
          }
          el.focus?.()
        } catch {
          // 忽略不支持 Range 的旧浏览器
        }
      }
      const copy = async () => {
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(command)
          } else {
            selectText()
            if (!document.execCommand('copy')) throw new Error('copy failed')
          }
          setCopied(true)
          if (timer.current) clearTimeout(timer.current)
          timer.current = setTimeout(() => setCopied(false), 2000)
        } catch {
          selectText()
        }
      }
      const cmdClass = 'dsh-multi-server-monitor-cache-command'
      return h('div', {
        style: { display: 'flex', flexDirection: 'column', gap: '4px' },
      },
        h('style', null,
          `.${cmdClass}{box-sizing:border-box;width:100%;max-width:100%;margin:0;padding:6px 8px;` +
          `border:1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.3));border-radius:6px;` +
          `background:transparent;color:inherit;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;` +
          `font-size:11px;line-height:1.5;white-space:nowrap;overflow-x:auto;overflow-y:hidden;` +
          `scrollbar-width:thin;user-select:text;cursor:text;}` +
          `.${cmdClass}::-webkit-scrollbar{height:6px;}` +
          `.${cmdClass}::-webkit-scrollbar-thumb{background:rgba(128,128,128,.45);border-radius:3px;}` +
          `@media(max-width:720px){.${cmdClass}{white-space:pre-wrap;word-break:break-all;overflow-x:hidden;}}`),
        h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
          h('div', { style: { fontSize: '12px', fontWeight: 400 } }, t('remoteCacheInstallTitle')),
          h('button', {
            style: { ...S.btn, padding: '2px 10px', fontSize: '11px' },
            onClick: copy,
          }, copied ? t('copied') : t('copyCommand')),
        ),
        h('div', { style: { ...S.small, marginTop: 0, lineHeight: 1.4 } }, t('remoteCacheInstallHint')),
        h('pre', {
          ref,
          className: cmdClass,
          tabIndex: 0,
          onClick: selectText,
          children: command,
        }),
      )
    }

    /**
     * 删除确认条。
     *
     * 不用 window.confirm：它在手机浏览器上样式不可控、容易被当成广告拦掉，
     * 而且只能放一行字，说不清「会删掉什么」。这里在表格下方展开一条确认，
     * 把要删的数据目录和记录数写清楚，再让用户点「确认删除」。
     */
    function RemoveConfirm({ host, onCancel, onConfirm, t }) {
      return h('div', {
        style: {
          display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center',
          marginTop: '8px', padding: '8px 10px', borderRadius: '6px',
          border: '1px solid #d64545', background: 'rgba(214,69,69,.08)',
        },
      },
        h('div', { style: { flex: '1 1 260px', fontSize: '12px', lineHeight: 1.5 } },
          h('strong', null, t('hostRemoveTitle', { name: host.label || host.name })),
          h('div', { style: S.small }, t('hostRemoveDetail'))),
        h('button', {
          style: { ...S.btn, borderColor: '#d64545', color: '#d64545', fontWeight: 600 },
          onClick: onConfirm,
        }, t('hostRemoveConfirmBtn')),
        h('button', { style: S.btn, onClick: onCancel }, t('cancel')),
      )
    }

    /** 删除主机：远程主机连同历史数据一起删，本机不可删。 */
    async function onRemoveHost(name, t, bump) {
      if (!name) return
      try {
        const r = await fetch(API + '/hosts/remove', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name }),
        })
        if (r.ok) bump((x) => x + 1)
      } catch {
        // 失败时保持原状，看板下一轮刷新会显示服务端状态
      }
    }

    function Panel({ t }) {
      const [data, setData] = React.useState(null)
      const [targets, setTargets] = React.useState({ available: false, targets: [] })
      const [tick, setTick] = React.useState(0)
      const [loadError, setLoadError] = React.useState('')
      const [refreshing, setRefreshing] = React.useState(false)
      // 当前选中的主机。默认取服务端报告的本机名。
      const [host, setHost] = React.useState('')
      const [hosts, setHosts] = React.useState([])
      const [showForm, setShowForm] = React.useState(false)
      const [editing, setEditing] = React.useState(null)
      const [pendingRemove, setPendingRemove] = React.useState(null)
      const [cacheInstall, setCacheInstall] = React.useState(null)

      React.useEffect(() => {
        let alive = true
        async function load() {
          try {
            const q = host ? `?host=${encodeURIComponent(host)}` : ''
            const r = await fetch(`${API}/summary${q}`, { credentials: 'same-origin' })
            if (!r.ok) throw new Error(`HTTP ${r.status}`)
            const d = await r.json()
            if (!alive) return
            setData(d)
            setLoadError('')
            if (Array.isArray(d.hosts)) setHosts(d.hosts)
            // 服务端返回实际使用的主机名（未指定时是本机），据此同步选中项
            // d.host 是内部名（目录名），所有按主机取数的接口都用它
            if (!host && d.host) setHost(d.host)
          } catch (e) {
            if (alive) setLoadError(String(e?.message ?? e))
          }
        }
        load()
        const id = setInterval(load, REFRESH_MS)
        return () => { alive = false; clearInterval(id) }
      }, [tick, host])

      React.useEffect(() => {
        let alive = true
        fetch(`${API}/targets`, { credentials: 'same-origin' })
          .then((r) => r.json())
          .then((d) => { if (alive) setTargets(d) })
          .catch(() => {})
        return () => { alive = false }
      }, [tick])

      const savePolicy = async (policy) => {
        const r = await fetch(API + '/config', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ policy }),
        })
        const d = await r.json()
        if (!r.ok) throw new Error(d?.error || ('HTTP ' + r.status))
        setTick((x) => x + 1)
        return d.policy
      }

      const saveThresholds = async (thresholds) => {
        const q = host ? `?host=${encodeURIComponent(host)}` : ''
        const r = await fetch(`${API}/thresholds` + q, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ thresholds }),
        })
        const d = await r.json()
        if (!r.ok) throw new Error(d?.error || `HTTP ${r.status}`)
        setTick((x) => x + 1)
        return d.thresholds
      }

      if (loadError && !data) {
        return h('div', { style: S.wrap }, h('div', { style: S.sub }, `${t('loading')} ${loadError}`))
      }
      if (!data) return h('div', { style: S.wrap }, h('div', { style: S.sub }, t('loading')))
      if (!data.ok) {
        return h('div', { style: S.wrap },
          h('div', { style: S.h1 }, t('title')),
          h('div', { style: S.small }, t('noData')),
          data.error ? h('div', { style: S.notice }, t('error', { msg: data.error })) : null,
        )
      }

      const rec = data.record
      const cpu = rec.cpu || {}
      const mem = rec.mem || {}
      const gpus = rec.gpu || []
      const intervalSec = data.interval_seconds || 60
      const ageMin = rec.ts_ms ? (Date.now() - rec.ts_ms) / 60000 : null
      const stale = ageMin !== null && ageMin > (intervalSec * 3) / 60
      // 进程级内存口径：PSS 需要 root，非 root 一律是 RSS，
      // 而 RSS 会把共享内存重复计数（vLLM 4 个 worker 各显示 105 GB）。
      // 界面上如实标出来，避免用户拿它去对比物理内存。
      // 内存：按 unit 归因后的合计，与「内存占用 TOP」表同一口径。
      // TOP 表只展示前 20 个 unit，合计要基于全部 unit，所以用属性总量而不是表内求和。
      const memAttrBytes = (rec.attr?.mem_units || [])
        .reduce((sum, u) => sum + (Number(u.mem_bytes) || 0), 0)
      const memUsedPct = (Number(mem.total) || 0) > 0
        ? Math.round(memAttrBytes * 10000 / mem.total) / 100
        : (mem.used_pct ?? null)

      // GPU 概览卡：全部卡合计。
      // 利用率按卡数取平均（每张卡各自 0-100%，加起来没有意义）；
      // 显存按「已用总量 / 总量」算，而不是把百分比相加。
      const gpuUtilAvg = gpus.length
        ? gpus.reduce((sum, g) => sum + (Number(g.util_pct) || 0), 0) / gpus.length
        : null
      const gpuMemTotal = gpus.reduce((sum, g) => sum + (Number(g.mem_total_mb) || 0), 0)
      const gpuMemUsed = gpus.reduce((sum, g) => sum + (Number(g.mem_used_mb) || 0), 0)
      const gpuMemPct = gpuMemTotal > 0 ? (gpuMemUsed / gpuMemTotal) * 100 : null

      const memSources = new Set((rec.attr?.mem_units || []).map((u) => u.source).filter(Boolean))
      const memSource = memSources.size === 0
        ? ''
        : memSources.has('cgroup') && memSources.size === 1 ? t('memByCgroup')
          : memSources.has('pss') && memSources.size === 1 ? t('memByPss')
            : t('memByRss')

      const currentTarget = data.alert?.botId && data.alert?.targetId
        ? `${data.alert.botId}|${data.alert.targetId}` : ''

      const saveTarget = async (botId, targetId) => {
        const r = await fetch(`${API}/config`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ botId, targetId }),
        })
        const d = await r.json()
        if (!r.ok) throw new Error(d?.error || `HTTP ${r.status}`)
        setTick((x) => x + 1)
      }

      const selectHost = (name) => { setHost(name); setShowForm(false) }

      return h('div', { style: S.wrap },
        h('div', { style: S.header },
          h('div', { style: S.h1 }, t('title')),
          h('div', { style: S.sub }, t('subtitle', { sec: intervalSec })),
          h('div', { style: S.sub }, `${data.host_label || rec.host} · ${rec.ncpu} ${t('cores')}`),
          h('button', {
            style: { ...S.btn, marginLeft: 'auto', opacity: refreshing ? 0.6 : 1 },
            disabled: refreshing,
            onClick: async () => {
              // 点刷新要真的重新采一次，而不是把内存里的旧记录再读一遍
              setRefreshing(true)
              try {
                await fetch(API + '/refresh' + (host ? `?host=${encodeURIComponent(host)}` : ''), {
                  method: 'POST',
                  credentials: 'same-origin',
                  headers: { 'content-type': 'application/json' },
                  body: '{}',
                })
              } catch {
                // 采集失败也继续重读，至少能显示错误
              }
              setTick((x) => x + 1)
              setRefreshing(false)
            },
          }, refreshing ? t('refreshing') : t('refresh')),
        ),
        hosts.length > 0
          ? h(HostSwitcher, {
            hosts,
            // 切换器比较的是内部名，host 状态里存的就是它
            current: host || data.host,
            onSelect: selectHost,
            // 正在编辑时点「添加主机」：清掉编辑对象并强制打开空白表单，
            // 而不是把表单关掉（之前的 toggle 在编辑态下表现为「点一下就没」）
            onAdd: () => { setEditing(null); setShowForm(true); setCacheInstall(null) },
            t,
          })
          : null,
        showForm
          ? h(HostForm, {
            // 不同主机必须重新挂载表单；否则从 vultr 切到 code 时
            // useState 初始值仍是上一台主机，只有直接读 editing 的标题/命令会变。
            key: editing ? `edit:${editing.name}` : 'add',
            t,
            editing,
            onClose: () => { setShowForm(false); setEditing(null) },
            onAdded: (name, result) => {
              const command = result?.install_command
                || (result?.hosts || []).find((h) => h.name === name)?.install_command
              setShowForm(false)
              setEditing(null)
              setHost(name)
              setCacheInstall(command ? { host: name, command } : null)
              setTick((x) => x + 1)
            },
            onSaved: (name, result) => {
              const command = result?.install_command
                || (result?.hosts || []).find((h) => h.name === name)?.install_command
              setShowForm(false)
              setEditing(null)
              setCacheInstall(command ? { host: name, command } : null)
              setTick((x) => x + 1)
            },
          })
          : null,
        cacheInstall
          ? h(RemoteCacheCommand, {
            host: cacheInstall.host,
            command: cacheInstall.command,
            t,
            onDismiss: () => setCacheInstall(null),
          })
          : null,
        hosts.length > 0
          ? h(HostOverview, {
            hosts,
            // 切换器比较的是内部名，host 状态里存的就是它
            current: host || data.host,
            onSelect: selectHost,
            // 点删除只进入待确认状态，确认后才真正删除
            onManage: (name) => setPendingRemove(hosts.find((h) => h.name === name) || null),
            pendingRemove,
            onCancelRemove: () => setPendingRemove(null),
            onConfirmRemove: (name) => {
              setPendingRemove(null)
              onRemoveHost(name, t, setTick)
            },
            onEdit: (host) => { setEditing(host); setShowForm(true) },
            t,
          })
          : null,
        stale ? h('div', { style: S.notice }, t('stale', { min: fmt(ageMin, 0) })) : null,
        data.error ? h('div', { style: S.notice }, t('error', { msg: data.error })) : null,


        // 实时概览：主机四卡与 GPU 放在同一张可折叠卡片里，避免 GPU 只有小卡片没有归属
        h(CollapsiblePanel, { id: 'overview', title: t('overview'), t },
          h('div', { style: S.row },
            h(Card, {
              label: t('cpu'), value: fmt(cpu.util, 1), unit: '%', pct: cpu.util,
              detail: `${t('iowait')} ${fmt(cpu.iowait, 1)}% · ${t('load')} ${fmt(rec.load?.load1, 2)}`,
            }),
            // GPU 利用率单独一张卡：下面那排是逐卡显存，这里看的是「卡整体忙不忙」，
            // 两者口径不同，所以各占一张，不合并。
            h(Card, {
              label: t('gpu'),
              value: gpus.length ? fmt(gpuUtilAvg, 0) : '—',
              unit: gpus.length ? '%' : '',
              pct: gpus.length ? gpuUtilAvg : null,
              detail: gpus.length
                ? `${t('gpuCardsAvg', { n: gpus.length })} · ${t('vram')} ${fmt(gpuMemUsed / 1024, 0)}/${fmt(gpuMemTotal / 1024, 0)} GiB`
                : t('gpuNone'),
            }),
            // 内存卡用 (MemTotal - MemAvailable) / MemTotal，与告警判定、趋势图同一口径。
            // 进程归因合计放在悬停提示里：它包含可回收的 page cache 之外的部分，
            // 通常比卡片高出一截，需要看「谁占的」时再对照。
            h(Card, {
              label: t('mem'), value: fmt(mem.used_pct, 1), unit: '%', pct: mem.used_pct,
              detail: `${t('memTotal')} ${fmt((mem.total || 0) / 2 ** 30, 0)} GiB`
                + ` · ${t('avail')} ${fmt((mem.avail || 0) / 2 ** 30, 0)} GiB`
                + (mem.swap_used_pct !== null && mem.swap_used_pct !== undefined
                  ? ` · ${t('swapLabel')} ${fmt(mem.swap_used_pct, 0)}%` : ''),
              title: `${t('memAttrHint')} ${fmt(memUsedPct, 1)}%（${fmt(memAttrBytes / 2 ** 30, 1)} GiB）`,
            }),
            h(DiskCard, { disks: rec.disks || [], t }),
            // 注意：这里必须是「组件调用」而不是「组件元素 + 展开」。
            // h(DiskMiniCards, ...) 返回的是单个 React 元素，对它做展开会抛
            // "Spread syntax requires ...iterable to be a function"，
            // 整个 Panel 渲染失败，表现为点插件后右侧空白。
            ...DiskMiniCards({ disks: rec.disks || [], t }),
            h(TrafficCard, {
              traffic: rec.traffic,
              caps: data.capabilities?.vnstat,
              config: data.traffic_config,
              t,
            }),
          ),
          gpus.length > 0 ? h('div', { style: S.row }, gpus.map((g) => h(Card, {
              key: g.index,
              label: `GPU ${g.index}`,
              value: fmt(g.mem_used_pct, 1), unit: '%',
              pct: g.mem_used_pct,
              detail: `${t('vramPct')} · ${fmt(g.temp_c, 0)}°C · ${fmt(g.power_w, 0)}W`,
            }))) : null,
        ),

        h(RaidCard, {
          raid: rec.raid,
          probe: data.capabilities?.raid,
          installer: data.capabilities?.raid_installer,
          t,
        }),

        h(TrafficPanel, {
          host,
          caps: data.capabilities?.vnstat,
          config: data.traffic_config,
          t,
        }),

        h(TrendSection, { t, thresholds: data.thresholds, host }),

        h(TopPanel, { rec, t }),

        h(CollapsiblePanel, { id: 'incidents', title: t('incidents'), t },
          (data.push_log || []).length === 0
            ? h('div', { style: S.small }, t('noPush'))
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
              // 只显示最近 10 条：更早的记录去 events.log 查
              h('div', { style: S.tableWrap }, h('table', { style: S.table },
                h('thead', null, h('tr', null,
                  h('th', { style: S.th }, '时间'),
                  h('th', { style: S.th }, '指标'),
                  h('th', { style: S.th }, '结果'),
                )),
                h('tbody', null, [...(data.push_log || [])].reverse().slice(0, 10).map((p, i) => h('tr', { key: i },
                  h('td', { style: S.td }, fmtLocalTime(Date.parse(p.at))),
                  h('td', { style: S.td }, (p.alerts || []).join(', ')),
                  h('td', { style: S.td }, p.status + (p.reason ? ` (${p.reason})` : '')),
                ))),
              )),
              (data.push_log || []).length > 10
                ? h('div', { style: S.small }, t('incidentsMore', { n: (data.push_log || []).length - 10 }))
                : null,
            ),
        ),

        h(PolicyEditor, {
          policy: data.alert?.policy || {},
          onSave: savePolicy,
          t,
        }),

        h(TargetPicker, {
          targets: targets.targets || [],
          available: Boolean(targets.available),
          current: currentTarget,
          onSave: saveTarget,
          t,
        }),

        h(BaselineBanner, { t, host, onApplied: () => setTick((x) => x + 1) }),

        h(ThresholdEditor, {
          host,
          thresholds: data.thresholds,
          onSave: saveThresholds,
          t,
          intervalSec,
        }),

        // 时间按浏览器所在时区换算。
        // 之前直接截 rec.ts（UTC 字符串），东八区会显示成早 8 小时，
        // 看起来像「数据是 15:40 更新的」而实际是 23:40。
        // ts_ms 是这台 DSH 收到数据的时刻，远程主机也一样，
        // 所以多台主机的更新时间可以直接横向比较。
        h('div', { style: S.small }, t('updated', { time: fmtLocalTime(rec.ts_ms) })),
      )
    }


    // ------------------------------------------------------------------
    // 趋势图：纯 SVG 手写，不引入图表库（客户端插件只能 require React）
    // ------------------------------------------------------------------

    const RANGE_LABELS = {
      '1h': '1 小时', '6h': '6 小时', '24h': '24 小时', '7d': '7 天', '30d': '30 天',
    }
    const TREND_RANGE_KEY = 'dsh-multi-server-monitor.trend.ranges'
    const CHART_COLORS = {
      'cpu.util': '#3b82f6', 'mem.used_pct': '#8b5cf6', 'gpu.util': '#10b981',
      'gpu.mem_pct': '#f59e0b', 'gpu.temp': '#ef4444', 'cpu.iowait': '#06b6d4',
      'load.per_core': '#6366f1', 'swap.used_pct': '#ec4899', 'net.retrans_pct': '#14b8a6',
      'net.rx_mbps': '#0ea5e9', 'net.tx_mbps': '#f97316', 'gpu.power_pct': '#a855f7',
      'disk.used_pct': '#84cc16',
    }
    // 默认选中并在图例里排最前的 5 个核心指标
    const DEFAULT_CHART_METRICS = [
      'cpu.util', 'mem.used_pct', 'gpu.util', 'gpu.mem_pct', 'disk.used_pct',
    ]
    // 图例排序：核心指标排前，其余按这个顺序补在后面
    const METRIC_PRIORITY = [
      'cpu.util', 'mem.used_pct', 'gpu.util', 'gpu.mem_pct', 'disk.used_pct',
      'cpu.iowait', 'load.per_core', 'swap.used_pct',
      'net.retrans_pct', 'net.rx_mbps', 'net.tx_mbps', 'traffic.quota_pct',
      'gpu.temp', 'gpu.power_pct',
    ]
    /** 按优先级排序：核心指标在前，未列出的按原顺序接在后面。 */
    function sortMetrics(list) {
      const rank = (m) => {
        const i = METRIC_PRIORITY.indexOf(m)
        return i === -1 ? METRIC_PRIORITY.length : i
      }
      return [...list].sort((a, b) => {
        const d = rank(a) - rank(b)
        return d !== 0 ? d : list.indexOf(a) - list.indexOf(b)
      })
    }

    function chartNum(v, unit) {
      if (v === null || v === undefined || Number.isNaN(v)) return '—'
      const n = Number(v)
      let s
      if (Math.abs(n) >= 100) s = String(Math.round(n))
      else if (Math.abs(n) >= 10) s = n.toFixed(1)
      else s = n.toFixed(2)
      return unit ? s + unit : s
    }

    function chartTime(ms, range) {
      const d = new Date(ms)
      const p = (n) => String(n).padStart(2, '0')
      if (range === '7d' || range === '30d') return p(d.getMonth() + 1) + '-' + p(d.getDate())
      return p(d.getHours()) + ':' + p(d.getMinutes())
    }

    /** 序列 → SVG path。遇到 null 断开，不把缺口连成直线。 */
    function buildPath(values, xOf, yOf, timestamps, gapMs) {
      let d = ''
      let pen = false
      let lastTs = null
      for (let i = 0; i < values.length; i += 1) {
        const v = values[i]
        if (v === null || v === undefined) {
          // 没有 gapMs 时保持旧行为：空桶就断开。有 gapMs 时先保留笔，
          // 等下一个有效点再看时间戳间隔，避免稀疏采样把线全部切碎。
          if (!Number.isFinite(gapMs)) pen = false
          continue
        }
        const ts = timestamps ? timestamps[i] : null
        // 空桶只代表这个区间没样本；1 小时图桶宽 30 秒而采样 60/180 秒时，
        // 每个点之间都会隔一个空桶。只有间隔超过采样节奏容差才真正断线。
        if (pen && Number.isFinite(gapMs) && lastTs !== null && ts !== null && ts - lastTs > gapMs) {
          pen = false
        }
        const x = xOf(i)
        const y = yOf(v)
        if (Number.isNaN(x) || Number.isNaN(y)) { pen = false; continue }
        d += (pen ? 'L' : 'M') + x.toFixed(1) + ',' + y.toFixed(1)
        pen = true
        lastTs = ts
      }
      return d
    }

    /** 最大值向上取整到好看的刻度（1/2/5 × 10^n）。 */
    function niceCeil(v) {
      if (v <= 0) return 1
      const exp = Math.floor(Math.log10(v))
      const base = Math.pow(10, exp)
      const norm = v / base
      const mult = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10
      return mult * base
    }

    function TrendChart({ data, range, selected, hoverIndex, onHover, height }) {
      const H = height || 200
      const padL = 44, padR = 12, padT = 10, padB = 22

      // 宽度跟随容器实测值，而不是写死 800。
      // 写死时容器更宽（如 1200px）会左右各留白，鼠标落在留白区算出的索引全错，
      // 表现为「悬停点与选中点越靠两边偏移越大」。
      const wrapRef = React.useRef(null)
      const [W, setW] = React.useState(800)
      React.useEffect(() => {
        const el = wrapRef.current
        if (!el || typeof ResizeObserver === 'undefined') return undefined
        const ro = new ResizeObserver((entries) => {
          const w = entries[0]?.contentRect?.width
          if (w) setW((prev) => (Math.abs(prev - Math.round(w)) > 1 ? Math.max(320, Math.round(w)) : prev))
        })
        ro.observe(el)
        const first = el.getBoundingClientRect().width
        if (first) setW(Math.max(320, Math.round(first)))
        return () => ro.disconnect()
      }, [])

      const innerW = Math.max(1, W - padL - padR)
      const innerH = H - padT - padB

      const hasData = Boolean(data && data.timestamps && data.timestamps.length
        && selected.some((m) => (data.series[m]?.avg || []).some((v) => v !== null)))

      let yMax = 0
      if (hasData) {
        for (const m of selected) {
          for (const v of data.series[m]?.max || []) {
            if (v !== null && v > yMax) yMax = v
          }
          const th = data.meta?.[m]?.threshold
          if (th && th.crit !== null && th.crit !== undefined && th.crit > yMax) yMax = th.crit
        }
      }
      if (yMax <= 0) yMax = 1
      const allPercent = selected.length > 0
        && selected.every((m) => data?.meta?.[m]?.unit === '%')
      yMax = allPercent ? Math.max(yMax, 100) : niceCeil(yMax)

      const n = hasData ? data.timestamps.length : 0
      const xOf = (i) => padL + (n <= 1 ? 0 : (i / (n - 1)) * innerW)
      const yOf = (v) => padT + innerH - (Math.min(v, yMax) / yMax) * innerH

      const yTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => ({
        y: padT + innerH - f * innerH,
        label: chartNum(f * yMax, ''),
      }))

      const xTicks = []
      if (hasData) {
        const step = Math.max(1, Math.floor(n / 5))
        for (let i = 0; i < n; i += step) {
          xTicks.push({ x: xOf(i), label: chartTime(data.timestamps[i], range) })
        }
      }

      const hover = (hoverIndex !== null && hoverIndex !== undefined && hasData)
        ? { i: hoverIndex, x: xOf(hoverIndex) }
        : null

      const children = []
      yTicks.forEach((tk, i) => {
        children.push(h('line', {
          key: 'gy' + i, x1: padL, x2: W - padR, y1: tk.y, y2: tk.y,
          stroke: 'currentColor', strokeOpacity: 0.1, strokeWidth: 1,
        }))
        children.push(h('text', {
          key: 'ty' + i, x: padL - 6, y: tk.y + 3.5, textAnchor: 'end',
          fontSize: 10, fill: 'currentColor', fillOpacity: 0.45,
        }, tk.label))
      })
      xTicks.forEach((tk, i) => {
        children.push(h('text', {
          key: 'tx' + i, x: tk.x, y: H - 6, textAnchor: 'middle',
          fontSize: 10, fill: 'currentColor', fillOpacity: 0.45,
        }, tk.label))
      })
      selected.forEach((m) => {
        const th = data?.meta?.[m]?.threshold
        if (!th || th.warn === null || th.warn === undefined) return
        const y = yOf(th.warn)
        children.push(h('line', {
          key: 'th-' + m, x1: padL, x2: W - padR, y1: y, y2: y,
          stroke: CHART_COLORS[m] || '#888', strokeOpacity: 0.35,
          strokeWidth: 1, strokeDasharray: '4 4',
        }))
      })
      if (hasData) {
        selected.forEach((m) => {
          const series = data.series[m]
          if (!series) return
          const d = buildPath(series.avg, xOf, yOf, data.timestamps, data.gap_ms)
          if (!d) return
          children.push(h('path', {
            key: 'p-' + m, d, fill: 'none',
            stroke: CHART_COLORS[m] || '#888', strokeWidth: 1.6,
            strokeLinejoin: 'round', strokeLinecap: 'round',
            vectorEffect: 'non-scaling-stroke',
          }))
        })
      }
      if (hover) {
        children.push(h('line', {
          key: 'hv', x1: hover.x, x2: hover.x, y1: padT, y2: padT + innerH,
          stroke: 'currentColor', strokeOpacity: 0.25, strokeWidth: 1,
        }))
        selected.forEach((m) => {
          const v = data.series[m]?.avg?.[hover.i]
          if (v === null || v === undefined) return
          children.push(h('circle', {
            key: 'dt-' + m, cx: hover.x, cy: yOf(v), r: 3,
            fill: CHART_COLORS[m] || '#888',
            stroke: 'var(--dsw-alias-bg-elevated, #fff)', strokeWidth: 1.5,
          }))
        })
      }
      if (!hasData) {
        children.push(h('text', {
          key: 'empty', x: W / 2, y: H / 2, textAnchor: 'middle',
          fontSize: 12, fill: 'currentColor', fillOpacity: 0.4,
        }, '这个时间范围内没有数据'))
      }

      return h('div', { ref: wrapRef, style: { width: '100%', height: H + 'px' } },
      h('svg', {
        viewBox: '0 0 ' + W + ' ' + H,
        // viewBox 宽度已等于容器宽度，缩放比恒为 1，坐标可直接换算
        preserveAspectRatio: 'none',
        style: { width: '100%', height: H + 'px', display: 'block', overflow: 'visible' },
        onMouseLeave: () => onHover && onHover(null),
        onMouseMove: (e) => {
          if (!hasData) return
          const rect = e.currentTarget.getBoundingClientRect()
          const px = ((e.clientX - rect.left) / rect.width) * W
          const idx = Math.round(((px - padL) / innerW) * (n - 1))
          if (onHover) onHover(Math.max(0, Math.min(n - 1, idx)))
        },
      }, children),
      )
    }

    function TrendLegend({ data, selected, hoverIndex, onToggle, metrics }) {
      const hoverTs = (hoverIndex !== null && hoverIndex !== undefined && data?.timestamps)
        ? data.timestamps[hoverIndex] : null
      return h('div', {
        style: { display: 'flex', flexWrap: 'wrap', gap: '6px 14px', alignItems: 'center', fontSize: '12px' },
      },
      (metrics || []).map((m) => {
        const on = selected.includes(m)
        const meta = data?.meta?.[m]
        const v = (on && hoverIndex !== null && hoverIndex !== undefined)
          ? data?.series?.[m]?.avg?.[hoverIndex] : null
        return h('button', {
          key: m,
          onClick: () => onToggle && onToggle(m),
          title: on ? '点击隐藏' : '点击显示',
          style: {
            display: 'flex', alignItems: 'center', gap: '6px',
            padding: '3px 8px', borderRadius: '6px', cursor: 'pointer',
            border: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.25))',
            background: on ? 'var(--dsw-alias-bg-selected, rgba(128,128,128,.12))' : 'transparent',
            color: 'inherit', fontFamily: 'inherit', fontSize: '12px',
            opacity: on ? 1 : 0.45,
          },
        },
        h('span', {
          style: { width: '8px', height: '8px', borderRadius: '50%',
            background: CHART_COLORS[m] || '#888', flexShrink: 0 },
        }),
        meta?.label || m,
        (v !== null && v !== undefined) ? h('strong', {}, chartNum(v, meta?.unit || '')) : null,
        )
      }),
      hoverTs ? h('span', {
        style: { marginLeft: 'auto', opacity: 0.5, fontSize: '11px' },
      }, new Date(hoverTs).toLocaleString('zh-CN', {
        month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
      })) : null,
      )
    }

    /** 趋势区块：范围切换 + 指标图例 + 图表。 */
    function TrendSection({ t, thresholds, host }) {
      // 每个主机的趋势时间范围独立保存，切换主机不互相影响。
      // 同时持久化到 localStorage，刷新页面后恢复每台主机上次的选择。
      const [rangeByHost, setRangeByHost] = React.useState(() => {
        try {
          const raw = JSON.parse(localStorage.getItem(TREND_RANGE_KEY) || '{}')
          if (!raw || typeof raw !== 'object') return {}
          const out = {}
          for (const [key, value] of Object.entries(raw)) {
            if (typeof value === 'string' && Object.prototype.hasOwnProperty.call(RANGE_LABELS, value)) {
              out[key] = value
            }
          }
          return out
        } catch {
          return {}
        }
      })
      React.useEffect(() => {
        try { localStorage.setItem(TREND_RANGE_KEY, JSON.stringify(rangeByHost)) } catch { /* 隐私模式忽略 */ }
      }, [rangeByHost])
      const [selected, setSelected] = React.useState(DEFAULT_CHART_METRICS)
      const [data, setData] = React.useState(null)
      const [error, setError] = React.useState('')
      const [hover, setHover] = React.useState(null)
      const [loading, setLoading] = React.useState(false)
      const hostKey = host || ''
      const range = rangeByHost[hostKey] || '24h'
      const changeRange = (next) => {
        setRangeByHost((cur) => ({ ...cur, [hostKey]: next }))
        setHover(null)
      }
      React.useEffect(() => { setHover(null) }, [host])

      // 趋势按主机取数：切换主机要重新拉，否则会显示上一台的曲线
      const load = React.useCallback(async (rng) => {
        setLoading(true)
        try {
          const q = host ? `&host=${encodeURIComponent(host)}` : ''
          const res = await fetch(API + '/trend?range=' + encodeURIComponent(rng) + q, {
            credentials: 'same-origin',
          })
          if (!res.ok) throw new Error('HTTP ' + res.status)
          const d = await res.json()
          setData(d)
          setError('')
        } catch (e) {
          setError(String(e?.message ?? e))
        } finally {
          setLoading(false)
        }
        // 主机变了必须重新取数，否则切过去还显示上一台的曲线
      }, [host])

      React.useEffect(() => { load(range) }, [range, load])

      // 数据里出现新的 GPU 指标时，默认把它们加进来
      React.useEffect(() => {
        if (!data?.meta) return
        const avail = Object.keys(data.meta)
        setSelected((cur) => {
          const keep = cur.filter((m) => avail.includes(m))
          if (keep.length > 0) return keep
          // 首次加载：核心指标里这台机器真有的全部选中
          return DEFAULT_CHART_METRICS.filter((m) => avail.includes(m))
        })
      }, [data?.meta])

      const toggle = (m) => {
        setSelected((cur) => (cur.includes(m) ? cur.filter((x) => x !== m) : [...cur, m]))
      }

      const allMetrics = sortMetrics(data?.meta ? Object.keys(data.meta) : DEFAULT_CHART_METRICS)

      return h(CollapsiblePanel, {
        id: 'trend',
        title: t('trend'),
        t,
      },
        h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '4px', flexWrap: 'wrap' } },
          Object.keys(RANGE_LABELS).map((k) => h('button', {
            key: k,
            onClick: () => changeRange(k),
            style: {
              ...S.btn,
              padding: '3px 9px',
              background: range === k
                ? 'var(--dsw-alias-bg-selected, rgba(128,128,128,.16))'
                : 'transparent',
              opacity: range === k ? 1 : 0.6,
            },
          }, RANGE_LABELS[k]))),
        error ? h('div', { style: S.notice }, t('trendError', { msg: error })) : null,
        h(TrendLegend, {
          data, selected, hoverIndex: hover, onToggle: toggle, metrics: allMetrics,
        }),
        h(TrendChart, {
          data, range, selected, hoverIndex: hover, onHover: setHover, height: 220,
        }),
        h('div', { style: S.small },
          loading ? t('loading')
            : data
              ? t('trendMeta', {
                n: data.sample_count,
                buckets: data.points,
                bucket: Math.max(1, Math.round((data.bucket_ms || 0) / 60000)),
              })
              : ''),
      )
    }

    /**
     * 侧边栏面板图标。
     *
     * 必须与 DSH 原生面板（插件、自动化任务）对齐：
     *   - 尺寸由 sidebar 传入（展开 16、收起 18），不能写死
     *   - 必须是行的「直接图标子元素」，不能包 span，否则会变成行内基线而比文字高
     *   - 用 currentColor 继承前景色，深浅主题自动适配
     *   - 无障碍标签由 sidebar 自己提供，这里 aria-hidden
     *
     * 图形：一块显示器 + 三根高度递增的柱子（监控/趋势的通用隐喻），
     * 描边 1.6 在 16px 下仍然清晰，不会糊成一团。
     */
    function ServerIcon({ size = 16 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16',
        fill: 'none', 'aria-hidden': 'true', focusable: 'false',
        style: { display: 'block', flexShrink: 0 },
      },
      h('rect', {
        x: 1.4, y: 2.6, width: 13.2, height: 8.6, rx: 1.6,
        stroke: 'currentColor', strokeWidth: 1.4,
      }),
      h('rect', { x: 4.1, y: 6.1, width: 1.7, height: 3.6, rx: 0.5, fill: 'currentColor', opacity: 0.95 }),
      h('rect', { x: 7.15, y: 4.6, width: 1.7, height: 5.1, rx: 0.5, fill: 'currentColor', opacity: 0.7 }),
      h('rect', { x: 10.2, y: 5.5, width: 1.7, height: 4.2, rx: 0.5, fill: 'currentColor', opacity: 0.5 }),
      h('path', {
        d: 'M6.2 13.6h3.6', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round',
      }),
      )
    }

    /**
     * 侧边栏入口。
     *
     * sidebar.panellist 是「全局面板图标」槽位，宿主自己把内容渲染成导航行里的
     * 图标位（按钮、无障碍标签、选中态背景都由宿主负责）。
     * 所以这里必须直接返回 svg，不能包 span/div——
     * 包一层会让它变成行内盒的基线，图标比文字高出几像素，与原生面板对不齐。
     * 参考 DSH 自带的 TaskManagerIcon 与 PluginsPanelIcon。
     */
    function NavButton({ size }) {
      return h(ServerIcon, { size: size || 16 })
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        // locale 命名空间必须全局唯一：原插件已占用 server-monitor，
        // 复用会让第二个插件在注册时抛错，整个客户端同步失败。
        ctx.effect(() => ctx.locale.register('multi-server-monitor', { zh, en }), 'dsh-multi-server-monitor: locale')
        const t = ctx.locale.bind('multi-server-monitor')

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: 'dsh-multi-server-monitor',
          order: 60,
          label: () => t('nav'),
        }, NavButton))

        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: 'dsh-multi-server-monitor',
          inject: () => ({ t }),
        }, Panel))
      },
    }
  },
})

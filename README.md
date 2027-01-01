# dsh-multi-server-monitor

Monitors the Linux servers your [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
can reach, the local one and remote ones over SSH: CPU, memory, GPU, disk and network. When a
threshold is breached it **names the service or container responsible** and pushes an alert to your IM.

Install it and it works — no agent to deploy on the monitored machines, no config file to edit,
no Python.

## Why this exists

[ServerCat](https://servercat.app/) shows you server status on your phone, but it does not alert,
and it does not tell you *which process* caused a spike. Netdata and Prometheus are powerful but
need a resident daemon (hundreds of MB) and still need process-exporter for per-service attribution.

This plugin takes a different position:

| | This plugin | Netdata | ServerCat |
|---|---|---|---|
| Runs inside DSH | ✅ | ❌ separate daemon | ❌ separate app |
| Per-service attribution | ✅ automatic | ⚠️ needs exporter | ❌ manual |
| Threshold alerts | ✅ | ✅ | ❌ |
| Memory cost | a few MB | ~350 MB | n/a |
| Setup | install the plugin | deploy + configure | enter SSH credentials |

## What it does

1. **Collects** every 60 seconds (120 for remote hosts) from `/proc`, `/sys`, `nvidia-smi` and
   `docker ps`. Read-only, and on a remote host it is one `sh` script over SSH.
2. **Attributes** a breach to a `container:`, `service:` or `proc:` unit using cgroup v2.
3. **Alerts** through DSH-IM (WeChat / QQ / any configured channel) after N consecutive samples.
4. **Records** an incident snapshot so you can investigate later.

## Install

```sh
dsh plugin --profile web install dsh-multi-server-monitor
```

Then restart DSH and refresh the browser. A 🖥 entry appears in the sidebar.

On first start the plugin creates `$DSH_HOME/dsh-multi-server-monitor/` with default thresholds.
Nothing else is required.

### Set an alert destination

1. Install the [DSH-IM](https://github.com/xdlg93/dsh-im) plugin and create a delivery target in its settings.
2. Open the sidebar 🖥 panel and pick that target under **Alert destination**.
3. Done — breaches now push to that target.

Without a destination the plugin still collects and records incidents; it just does not push.

## Metrics

| Group | Metrics | Source |
|---|---|---|
| CPU | util / user / system / iowait / steal | `/proc/stat` diff |
| Load | 1/5/15 min, running processes | `/proc/loadavg` |
| Pressure | CPU / memory / IO PSI | `/proc/pressure/*` |
| Memory | used %, available, swap, cache | `/proc/meminfo` |
| Disk | per-mount usage, inodes | `statfs` |
| Disk IO | per-device IOPS, throughput, await, util | `/proc/diskstats` diff |
| Network | per-NIC rate, errors, drops, TCP retransmits | `/proc/net/dev`, `/proc/net/snmp` |
| GPU | per-card util, VRAM, temp, power | `nvidia-smi` |
| Traffic | monthly / daily / 5-minute bytes, quota % | `vnstat` (optional) |

Each group is optional. No `nvidia-smi` means no GPU rows. No Docker means container
attribution is skipped. No PSI (kernel < 4.20) means those metrics are absent.

## How attribution works

Three unit types, all from cgroup v2:

- `container:<name>` — Docker container
- `service:<name>.service` — systemd service
- `proc:<comm>` — anything else, merged by process name

Three mistakes this deliberately avoids:

1. **`ps` `%CPU` is a lifetime average.** Using it to attribute a spike is wrong. This reads
   `/proc/[pid]/stat` `utime+stime` and diffs it across samples.
2. **RSS double-counts shared memory.** Four vLLM workers each showing 105 GB is not 420 GB of
   real usage. Containers use cgroup `memory.current` minus `inactive_file`; other processes use PSS
   (`smaps_rollup`, needs root) and fall back to RSS with the source recorded.
3. **cgroup `memory.current` includes page cache.** Subtracting `inactive_file` is what makes the
   container number match reality.

If the top unit accounts for less than 40% of the total, the alert says "multiple sources"
instead of inventing a culprit.

## The disk card

The disk card shows one aggregate number: used space across all **distinct block devices**
divided by their total capacity. It is not the fullest mount.

Deduplication matters here: `/`, `/tmp`, `/var/tmp` and similar paths are frequently the same
partition, so summing every mount counts one disk several times — on the machine this was
written on, that inflated 46.7 TiB of real capacity into 51.9 TiB.

A healthy aggregate can still hide a full disk, so each mount also gets its own card showing used
against total, because a percentage hides the absolute figure: 1.58% of 29 TiB is 445 GiB. A
host with a single disk shows only the aggregate card; the per-mount cards would repeat it.

Mounts below 0.1% of total capacity (EFI partitions) and bind mounts of an already-counted
device are left out of the per-mount cards, but still count toward the aggregate.

The trend chart's disk series uses the same aggregate, so the card and the chart never disagree.

## RAID health

Two kinds of RAID are covered, and they need different things.

### Software RAID (mdadm)

`/proc/mdstat` is readable by any user, so this works with no root, no tools and no setup. The
card lists each array with its state, the online/total member count, and the rebuild percentage
when one is running. Degraded and rebuilding arrays alert like hardware ones.

### Hardware RAID (MegaRAID, LSI, PERC)

Hardware RAID hides itself from the OS: no `/proc/mdstat` entry, one virtual disk in `lsblk`,
and nothing that shows a failed member. The plugin reads the controller directly when it can.

Hardware results win when both exist; mdadm is used when the hardware path has nothing to show.

The card appears when a controller or an mdadm array is detected. Three states:

| State | What you see |
|---|---|
| No controller | Nothing; the card is not rendered |
| Controller, no StorCLI | Download link and install hint; nothing is installed for you |
| StorCLI installed but no data | Amber "Unreadable" with the reason |

### StorCLI needs root, so a root timer collects it

`storcli` talks to the controller through `/dev/megaraid_sas_ioctl_node`, and that node's
`open()` requires root. Adding your user to the `disk` group is not enough — the permission
bits pass but the driver still refuses. DSH runs with `NoNewPrivileges=true`, so the plugin
cannot use `sudo` either.

The plugin therefore reads a file that a root timer writes:

```
dsh-raid-collect.timer (root, every 2 min)
  └── /usr/local/sbin/dsh-raid-collect.sh
        └── storcli /c0 show all, /c0/vall show, /c0/eall/sall show
              └── /run/dsh-raid/{c0,vall,eall,at}  (0644)
                    └── the plugin reads them
```

Files older than 10 minutes are ignored. When the plugin itself runs as root it also falls back
to calling `storcli` directly, so the timer is optional in that case.

### Setting it up on a machine with a MegaRAID controller

Do this once per host. Everything needs root; `sudo` inside a DSH terminal does not work
because the service runs with `NoNewPrivileges=true`, so use a normal terminal or SSH.

1. **Install StorCLI.** The plugin never installs it for you — the package differs per vendor,
   and a wrong build can leave the controller unresponsive.

   | Vendor | Where |
   |---|---|
   | ASUS PIKE (PIKE II 3108 series) | <https://www.asus.com.cn/support/> → search `PIKE` → 驱动程序和工具软件 → **Utilities** → the entry whose version looks like `007.xxxx.xxxx.xxxx` |
   | Broadcom / LSI | <https://support.broadcom.com/> → search `storcli` (free account required) |

   The ASUS package ships a `.deb` under `StorCLI/Ubuntu/`:

   ```bash
   sudo dpkg -i StorCLI/Ubuntu/storcli_*.deb
   /opt/MegaRAID/storcli/storcli64 /c0 show | head
   ```

   The second command must succeed **as root**. If it says `Controller 0 not found`, the
   device node is missing — the collector below creates nothing, so check
   `/proc/devices` for `megaraid_sas_ioctl` first.

2. **Install the collector.**

   ```bash
   sudo <plugin-dir>/scripts/install-raid-collector.sh
   ```

   `<plugin-dir>` is where the plugin lives. The RAID card shows this exact command once
   StorCLI is detected, so you can copy it from there instead of guessing the path.

   The script installs `/usr/local/sbin/dsh-raid-collect.sh`, sets up a systemd timer (or a
   `/etc/cron.d` entry when there is no systemd), runs one collection immediately, and prints
   the controller it found.

3. **Nothing else.** The plugin picks the data up within a minute; no restart needed.

### About the `disk` group

Adding your user to `disk` is **not** enough, and the plugin does not ask for it. `storcli`
opens `/dev/megaraid_sas_ioctl_node` through an ioctl whose handler checks for root, so the
permission bits pass but the open still fails with `EACCES`. The root timer is the way around
it, and it keeps the plugin itself unprivileged.

If you see `Unreadable` on the card after installing StorCLI, the collector is missing or its
files are stale (older than 10 minutes).

### RAID alerts

Four metrics feed the same threshold table and the same push target as everything else:

| Metric | Warn | Crit | Notes |
|---|---|---|---|
| `raid.vd_degraded` | 1 | 1 | Any degraded or offline array |
| `raid.pd_failed` | 1 | 1 | Any failed, offline or missing drive |
| `raid.rebuild_active` | 1 | — | A rebuild is running; the percentage is in the message |
| `raid.temp` | 60 °C | 75 °C | Controller temperature |

Two of these behave differently from the gauges around them, on purpose:

- **No debounce.** A failed drive is a discrete event, not a noisy reading, so these fire on the
  first sample instead of waiting for five.
- **No percentage hysteresis.** The recovery test is `value < limit - hysteresis`; on a 0/1 metric
  with 5% hysteresis that is `0 < -4`, which never holds, so the alert would stay firing forever.
  These entries set `hysteresis_pct: 0`.

A RAID alert names the array or drive, never a process:

```
🔴 RAID 坏盘  1（阈值 1，严重）
   位置：252:1（离线）
```

Recovery is pushed too — replacing a drive and finishing a rebuild is worth knowing about:

```
✅ [train] 已恢复  12-15 18:05
   RAID 坏盘  当前 0（持续 42 分钟）
```

Only entries marked `notify_recovery` push a recovery message, which is why a CPU alert falling
back to normal stays quiet. Turning on the global `notify_recovery` setting pushes recovery for
every metric.

### How many samples are enough

The gate scales with the sampling interval instead of being a fixed number. It takes the smaller
of 720 and 80% of what the interval can physically deliver in 24 hours:

| Interval | Samples in 24 h | Threshold |
|---|---|---|
| 30 s | 2880 | 720 |
| 60 s | 1440 | 720 |
| 120 s | 720 | 576 |
| 180 s | 480 | 384 |
| 300 s | 288 | 230 |

The 80% factor matches `BASELINE_MIN_COVERAGE`, so the sample gate and the coverage gate agree
instead of contradicting each other.

A fixed 720 was wrong: it is 24 hours divided by 120 seconds, which was the effective interval
before the scheduler bug was fixed. Once hosts really sampled at 180 seconds, 24 hours produced
480 samples and the fixed threshold could never be met — the card sat at "样本不足：477 / 720"
with 99.4% coverage. The card now shows the derived threshold and the interval it came from.

### Restarts and gaps

The baseline window is 24 hours of wall clock from `startAt`. A short restart changes nothing —
the timer and the samples both survive in `~/.dsh/dsh-multi-server-monitor/`, and DSH upgrades do
not touch that directory.

A gap does matter. On startup the plugin scans the samples inside the window; a single gap over
three hours, or five hours in total, counts as an interruption, because the window no longer
describes a continuous 24 hours.

What happens next depends on whether the baseline already produced a result:

| State | On interruption |
|---|---|
| Still collecting | `startAt` moves to now and collection restarts |
| Ready | The recommendation is **kept** and marked stale |

Keeping it is deliberate. The thresholds were learned from the samples before the gap, and a
machine being off overnight does not make them wrong. The card then shows:

```
⚠️ 之后检测到中断约 18 小时，推荐值来自中断前的数据。仍然可用，点「重新采集」可更新。
```

Pressing Re-collect clears the mark. An applied or dismissed baseline is never touched.

## Traffic (vnstat)

If a host has `vnstat` installed, the plugin reads its database and shows outbound traffic for
any direction you configure (`tx` by default). Quota accounting is per host: a 2 TB monthly
outbound allowance is just `quota: "2TB", direction: "tx"`. When a provider meters outbound
traffic only, checking the `tx` column is what matters.

The overview card shows month-to-date usage against the quota, plus vnstat's own month-end
estimate. The detail panel has three views matching the CLI:

| View | Underlying data | What it answers |
|---|---|---|
| Monthly | `vnstat -m` / `vnstat --json m` | Where is this month going? Last row is vnstat's estimate |
| Daily | `vnstat -d` / `vnstat --json d` | Which day spiked? Peak day is marked |
| 5-minute | `vnstat -5` / `vnstat --json f` | What happened at a specific moment? Top 3 peaks are marked |

Each view shows the latest 10 rows by default and has a Show all button that expands the rest
(up to 12 months, 100 days or 100 five-minute rows). Below every table the panel shows the real
row count plus two copyable commands for an SSH terminal: the matching
`vnstat -i <iface> -m/-d/-5 <count>` for the full history and `vnstat -i <iface> -l` for live rates.

The overview card, the detail quota summary, and alerts show actual traffic usage and estimates
in vnstat's binary units (KiB/MiB/GiB/TiB), matching the detail tables and the real outbound
bytes. Quota limits remain formatted in decimal units (GB/TB), matching provider billing. Quota
parsing accepts `2TB`, `500GB`, `2TiB` and raw byte counts, while percentage calculations always
use the exact configured byte value. The reset day accepts 1-30; when a month has fewer days than
configured (for example 30 in February), the boundary falls on that month's last day.

### Time basis

`vnstat` decides month and day boundaries from its own configuration in `/etc/vnstat.conf`:
`UseUTC` (0 = the host's system timezone, 1 = UTC), `MonthRotate` (day of month, default 1) and
`MonthRotateAffectsYears` (yearly roll-over only). The plugin displays vnstat's timestamps as
given and treats the vnstat month entry as the billing month, so the vnstat timezone must match
the provider's billing timezone.

If a provider's billing month starts at 00:00 UTC (UTC invoice timestamps), set `UseUTC 1` in
`/etc/vnstat.conf` and restart vnstat; the month boundary then starts at 00:00 UTC on the 1st.
Changing `UseUTC` or `MonthRotate` does not rewrite entries already in the vnstat database.

Collection is throttled to once every 5 minutes per host, matching vnstat's own database update
interval, and the last full snapshot is cached in `hosts/<name>/vnstat.json` so opening the
panel does not open an SSH connection. Hosts without vnstat are skipped silently; a host with a
quota configured but no vnstat shows an install hint instead.

Alerts use `traffic.quota_pct` (defaults: warn 80, crit 95). The metric only exists when a quota
is configured and data is available. The alert names the interface and the used/quota/estimate
figures rather than a process.

## History

The panel keeps a trend chart above the incidents list. Pick a window — 1 hour, 6 hours,
24 hours, 7 days or 30 days — and toggle any of 13 metrics on or off from the legend.
Hovering shows the value at that moment; dashed lines mark the configured warn threshold.

Raw samples are about 25 KB each, so seven days is roughly 250 MB. The Host aggregates them
server-side into a fixed number of buckets (120–360 points) and returns both the mean and the
peak per bucket, which keeps the response around 60 KB regardless of the window.

Gaps stay gaps: a bucket with no samples is `null`, not zero, so a stopped collector shows a
break in the line instead of a fake drop to the bottom.

## Thresholds

Defaults, editable in the panel or in `$DSH_HOME/dsh-multi-server-monitor/thresholds.json`:

| Metric | Warn | Crit | Strategy |
|---|---|---|---|
| `cpu.util` | 85% | 95% | saturation |
| `cpu.iowait` | 10% | 25% | fault |
| `load.per_core` | 1.0 | 2.0 | saturation |
| `mem.used_pct` | 85% | 95% | saturation |
| `swap.used_pct` | 25% | 60% | saturation |
| `net.retrans_pct` | 0.5% | 2% | fault |
| `gpu.mem_pct` | 97% | 99% | saturation |
| `gpu.temp` | 80°C | 88°C | saturation |
| `disk.used_pct` | 85% | 92% | saturation |
| `disk.io_await` | 20 ms | 100 ms | fault |

GPU utilisation defaults to 95/100 because a GPU doing inference sits at 99% by design —
that is healthy load, not an incident.

TCP retransmission uses a 15-sample sliding window and ignores windows under 1000 segments.
A single sample of "20 segments out, 19 retransmitted" reads as 95%, while the real daily rate
might be 0.09%. Small samples are noise, not outages.

### Alert behaviour

- **5 consecutive samples** (~5 min) before firing, so a one-off spike stays quiet.
- **Hysteresis**: recovery requires dropping below `threshold − 5%`, not just below the threshold.
- **Cooldown**: 120 minutes per metric.
- **Daily limit**: `0` = unlimited. Set to 1 if you want at most one push a day.
- **Recovery notices**: off by default.
- **Leave warn and crit empty** to disable detection and pushes for that metric entirely.
- **Record only** (`record_only` in `thresholds.json`, shown as a checkbox in the threshold table)
  keeps detection, incident snapshots and `events.log` entries, but skips DSH-IM pushes. It
  also suppresses recovery notices for that metric.

## Agent tools

The plugin registers two tools so the model can answer questions directly:

- `server_status` — current metrics plus the top services behind each resource; pass `host` to
  pick a host, omit it for an overview of all of them
- `server_incidents` — recent breaches with the attributed cause; pass `host` for a remote host

## Remote hosts

Add a host from the dashboard: name, address, port, user and the path to a private key. The form
tests the connection before saving, and the server tests it again, so a config that cannot connect
never gets stored.

What the monitored machine needs:

- SSH with key-based login (`ssh-copy-id`). Passwords are not supported and are never stored.
- `sh`, `awk` and `df`, which every Linux has.

Normally nothing is installed there. Each sample runs one script that reads `/proc` and `/sys`,
aggregates the result on that machine, and returns about 44 KB even with 4000 processes. On a
4-core machine that costs roughly one second of CPU per sample, which is why remote hosts default
to 120 seconds.

### Optional remote timer cache

For a remote host that must keep collecting while DSH is stopped, install the optional snapshot
service on that host. There is no collection-mode switch: while the remote host is reachable the
plugin always uses real-time SSH sampling; the cached snapshots are read automatically only when
DSH was down or the remote host was unreachable and comes back, to fill the missing time range.
The remote side only needs POSIX `sh`, `gzip`, `find`, `flock` (optional), and a systemd user or
system timer. No Node.js or DSH is required on the monitored host.

After adding the host in the DSH panel, the panel shows a copyable command pre-filled with the
actual host name (for example `sudo sh '/path/to/dsh-multi-server-monitor/scripts/install-remote-cache.sh' 'web01' --data-dir '...'`).
Run that one command on the monitoring host:

```sh
sudo sh /path/to/dsh-multi-server-monitor/scripts/install-remote-cache.sh web01
```

It reads the SSH address, user, key, spool directory, interval and retention from the host's entry
in `hosts.json`, uploads the five remote files to `/tmp` over SSH, unpacks them, and runs the
installer with remote `sudo`. If remote sudo needs a password, `ssh -t` prompts once. Use
`--data-dir DIR` when DSH uses a custom data directory, or `--dry-run` to print the plan without
connecting.

For a manual installation, copy `src/remote-probe.sh`, `scripts/remote-snapshot.sh`,
`scripts/install-remote-snapshot.sh`, `systemd/dsh-monitor-snapshot.service` and
`systemd/dsh-monitor-snapshot.timer` to the remote host, then run the installer with the target
settings. For example, as a normal SSH user:

```sh
sh install-remote-snapshot.sh \
  --probe remote-probe.sh \
  --snapshot remote-snapshot.sh \
  --service dsh-monitor-snapshot.service \
  --timer dsh-monitor-snapshot.timer \
  --interval 120 --retention-days 7
```

The installer creates a `systemd --user` timer in `~/.config/systemd/user`, or a system unit when
run as root. For a user timer to survive logout, an administrator must run
`loginctl enable-linger <user>`. Snapshots are written as gzipped probe outputs under the spool
directory (default `~/.local/share/dsh-monitor/spool` for user installs,
`/var/lib/dsh-monitor/spool` for root), and files older than the retention window are pruned.

In the host form, the optional remote cache directory must match the remote spool path (default
`/var/lib/dsh-monitor/spool` for a root install; use `~/.local/share/dsh-monitor/spool` or the
installer-reported path for a user install). The central collector does not poll the cache
continuously in normal operation: if a live SSH sample is due after a time gap, or after earlier
SSH failures, it reads cached snapshots newer than the last local sample, replays them with their
own remote timestamps, and stores them in the normal `metrics-YYYY-MM-DD.jsonl` history. A sync
cursor and the last raw snapshot are kept under `hosts/<name>/sync-state.json` and
`hosts/<name>/last-snapshot.txt`.

Backfilled samples from a DSH outage only restore metrics and trends: they do not trigger DSH-IM
pushes, and the alert state is reset so the next live sample starts fresh. This cache currently
captures the same metrics as `remote-probe.sh`; vnstat traffic and hardware RAID are not part of
the snapshot yet.

The probe drops kernel threads, merges plain processes by name, and expands containers and services
per process so GPU memory can still be attributed to the right container.

Each host keeps its own data, alert state machine and daily push quota. One noisy host cannot use
up the quota another host needs.

## Data layout

```
$DSH_HOME/dsh-multi-server-monitor/
├── hosts.json                          # local host + SSH hosts, no secrets
├── thresholds.json                     # defaults for every host
└── hosts/<name>/
    ├── metrics/metrics-YYYY-MM-DD.jsonl   # one line per sample
    ├── incidents/YYYY/MM/DD/INC-*.json    # full snapshot per breach
    ├── vnstat.json                        # cached vnstat detail (5 min TTL)
    ├── events.log
    └── state.json                         # alert state machine
```

Retention runs on every sample: metrics after 14 days, incidents after 90,
`events.log` rotates at 10 MB keeping 5 files. About 270 MB steady state at 60 s sampling.

## Configuration

Override in `cordis.patch.yml` if you need to:

```yaml
- insert:
    - id: multi-server-monitor
      name: dsh-multi-server-monitor
      config:
        intervalSeconds: 60          # local sampling
        remoteIntervalSeconds: 120   # SSH hosts, overridable per host
        maxConcurrentHosts: 3
        enableGpu: true
        enableDocker: true
        enablePss: false             # true only helps when running as root
        alert:
          dailyLimit: 0
          forSamples: 5
```

## Limitations

- **Collection normally runs only while the DSH Host runs.** The local host and remote hosts in
  live SSH mode stop sampling when DSH stops. Remote hosts with the timer cache installed keep writing local
  snapshots, which DSH pulls and replays after it starts again. For remote machines that are
  themselves down, use an external monitor.
- **Memory attribution uses RSS unless the collector runs as root.** RSS counts shared memory once
  per process, so a process group can appear to use more than the machine has. Containers are
  unaffected because they read cgroup. The dashboard states which figure it shows.
- **Remote hosts do not learn their own thresholds yet.** Baseline recommendations cover the local
  host; remote hosts use the global thresholds.
- **Linux only.** On macOS the plugin starts but only reports memory and load.
- **Trend history is limited to the retention window.** Metrics older than 14 days are deleted,
  so the 30-day view only shows what is still on disk.
- **Not a replacement for Prometheus.** No long-term TSDB, no PromQL, no dashboards beyond the panel.

## Development

```sh
node --test test/*.test.js   # unit tests
node test/remote-e2e.mjs     # runs the real SSH probe script through the sampler
```

## Releasing

Publishing touches five things: the commit, the tag, the GitHub release, the market index in
`docs/index.json`, and the Pages site that serves it. The order matters — a tag pushed in the
same commit that first adds `.github/workflows/release.yml` does not trigger the workflow, which
is how `v0.0.1`'s release went missing.

The full sequence, the two ordering constraints, and a troubleshooting table live in
[docs/RELEASING.md](docs/RELEASING.md).

## License

MIT

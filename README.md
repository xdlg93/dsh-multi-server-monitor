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

A healthy aggregate can still hide a full disk, so when any single device crosses 70% the card
adds a warning line naming the fullest mount. The trend chart's disk series uses the same
aggregate, so the card and the chart never disagree.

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

Nothing is installed there. Each sample runs one script that reads `/proc` and `/sys`, aggregates
the result on that machine, and returns about 44 KB even with 4000 processes. On a 4-core machine
that costs roughly one second of CPU per sample, which is why remote hosts default to 120 seconds.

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

- **Collection only runs while the DSH Host runs.** If the Host is down, nothing is sampled.
  For whole-machine failure detection, use an external monitor.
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

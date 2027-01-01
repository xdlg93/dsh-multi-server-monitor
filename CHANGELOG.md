# Changelog

## 0.1.18

### Fixed

- Traffic usage and month-end estimates now use vnstat's binary units
  (KiB/MiB/GiB/TiB) in the overview card, traffic detail quota summary and
  alerts, so the displayed usage matches the actual outbound bytes. Quota
  limits remain formatted in decimal GB/TB and percentages are unchanged.
- The traffic detail card title no longer includes "(vnstat)".
- Baseline progress lines (applied count and remaining differences) and the
  applied-at line now live inside the collapsible body, so they are hidden
  while the card is collapsed.

### Changed

- `engines.dsh` is widened to `>=0.2.1-rc.1 <0.5.0`. The plugin uses no newer
  runtime APIs; the engines test now covers the new lower boundary.

## 0.1.17

### Added

- Real-time overview, history trend, and RAID health cards now use the shared
  collapsible panel, with collapse state persisted in `localStorage`.
- Each host's trend time range is persisted independently in
  `localStorage` (`dsh-multi-server-monitor.trend.ranges`), so a page reload
  restores the last selected range for that host.

### Fixed

- Trend range buttons moved out of the collapsible header into the card body:
  they are hidden while collapsed and no longer crowd or misalign the
  collapse/expand button on narrow screens.

## 0.1.16

### Fixed

- Alert history times are displayed in the browser's local timezone instead of
  slicing the stored UTC ISO timestamp (which made events appear eight hours
  early in CST). The daily push limit now also uses the server's local date
  rather than the UTC date.
- Short trend ranges no longer render blank when the bucket width is smaller
  than the sampling interval. The trend API returns a `gap_ms` threshold based
  on the median sample spacing and bucket width; the chart connects across
  empty buckets only while the gap stays within that threshold.
- Trend time-range selection is now independent per host: choosing 1h or 6h on
  one host no longer changes the range shown for the others.
- Remote timer cache gap backfill keeps the earliest gap timestamp across
  intermittent live-SSH successes and retries until the cache sync succeeds,
  instead of advancing the start point with each successful live sample.

## 0.1.15

### Added

- Optional remote timer cache for SSH hosts. A systemd timer on the remote host
  writes gzipped `remote-probe.sh` snapshots into a local spool while DSH is
  stopped; when DSH comes back or a previously unreachable host reconnects,
  the monitor automatically pulls snapshots newer than the last local sample,
  replays them with their own remote timestamps into the normal metrics
  history, skips DSH-IM pushes for backfilled data, and resets the alert state
  for fresh live samples.
- `scripts/remote-snapshot.sh`, the `dsh-monitor-snapshot` systemd service/timer
  templates, and `scripts/install-remote-snapshot.sh` for remote installation.
- `scripts/install-remote-cache.sh`: one command on the monitoring host reads
  the selected host from `hosts.json`, uploads the five remote files, unpacks
  them and runs the remote installer with sudo.
- The host form shows a copyable install command for existing SSH hosts and
  after adding a host; the command uses the actual internal host name, script
  path and DSH data directory.

### Fixed

- Switching the edit target between hosts now remounts the host form, so fields
  other than the heading and install command no longer keep the previous
  host's values.
- Host form spacing is consistent; explanatory text sits closer to its field
  than section rows. The install command is a single-line scrollable field on
  desktop and wraps on narrow screens.
- Host cache fields no longer act as a manual collection-mode selector: live
  SSH remains primary whenever the host is reachable, and cached snapshots are
  read automatically only to fill a detected gap.

## 0.1.14

### Added

- Per-metric "Record only" (`record_only`) checkbox in the threshold table.
  Matching alerts still fire and write incident snapshots and `events.log`
  (marked `[记录但不推送]`), but skip DSH-IM pushes, recovery notices and the
  daily push quota. Saving thresholds and applying baseline recommendations
  now preserve per-metric extra fields such as `for_samples`,
  `hysteresis_pct`, `notify_recovery` and `record_only`.
- Collapsible panels for the alert policy and alert destination cards.

### Fixed

- Unsaved edits in the threshold table and alert policy card no longer get
  reset by the 30-second summary refresh. Drafts are only replaced when clean
  and the server value actually changed; switching hosts resets the threshold
  draft, and a successful save adopts the server response.
- GPU cards now say "N 卡平均利用率 · 显存 used/total GiB" in the overview
  detail and "显存使用率 · temp · power" on each card (no duplicate memory
  percentage), and the redundant GPU heading above the per-card row is gone.

## 0.1.13

### Fixed

- Compatibility with DSH 0.4.0-rc.1. DSH 0.4 moved the timer service to
  `std:timer`, so plugins injecting `timer` or reading `ctx.timer` no longer
  activate. The plugin no longer injects `timer`; the collection loop uses a
  standard interval with explicit cleanup, and the route smoke test no longer
  provides a timer stub.

## 0.1.12

### Added

- A vnstat-backed traffic module: monthly, daily and 5-minute views matching
  `vnstat -m`, `-d` and `-5`, with the monthly estimate line parsed from the
  text output. Per-host quota, direction (`tx` by default), reset day (1-30)
  and interface are configurable from Edit host.
- A traffic card with quota percentage, progress bar and month-end estimate.
  The detail panel shows the latest 10 rows per view, a Show all button that
  expands up to 12 months / 100 days / 100 five-minute rows, peak highlighting
  for days and the top 3 five-minute peaks, plus a footer with the real total
  and two SSH commands: the matching `vnstat -m/-d/-5 <count>` and
  `vnstat -l` for live rates.
- `traffic.quota_pct` alert (warn 80, crit 95) with interface/usage
  attribution and a history trend series. Data is collected at most every
  5 minutes per host, matching vnstat's own update interval.
- `vnstat` capability probing for local and SSH hosts; `vnstat.json` cache per
  host; `/traffic` route.

### Fixed

- The disk card no longer shows a "fullest mount" line: on a single-disk host
  it repeated the main percentage and on a multi-disk host each disk already
  has its own card. Single-disk cards also omit low inode percentages
  (shown only at 50% or above).
- Single-disk hosts no longer show a per-disk card alongside the aggregate
  disk card.
- Traffic percentages on the overview card use 2 decimals, and very small
  quota percentages still show a visible progress bar.
- `engines.dsh` documentation line matching package.json (`<0.5.0`).

### Notes

- If a provider's billing month starts at 00:00 UTC, align vnstat with
  `/etc/vnstat.conf` `UseUTC 1`; the monthly boundary becomes 1st 00:00 UTC.
  Changing `UseUTC` or `MonthRotate` does not rewrite existing database rows.

## 0.1.11

### Changed

- `engines.dsh` is now one range, `>=0.2.3-alpha.2 <0.5.0`, instead of a union
  of three caret ranges. The old form stopped at `^0.4.0-alpha.1`, so every
  DSH update past 0.4.0-alpha.1 was rejected as incompatible even though only
  the declaration was stale. Nothing in the plugin changed; this is the range
  catching up with reality.

### Added

- A test that checks the declaration with the same call DSH uses
  (`semver.satisfies(version, range, { includePrerelease: true })`), covering
  the accepted and rejected edges, and asserting that the DSH version actually
  installed on this machine satisfies the range.

## 0.1.10

### Fixed

- A host sampling every 180 seconds never finished its baseline. The sample
  gate was a fixed 720, which is 24 hours divided by 120 seconds — the
  effective interval back when the scheduler ran at double speed. At 180
  seconds 24 hours yields 480 samples, so 477 with 99.4% coverage still read
  as "样本不足：477 / 720". The gate is now the smaller of 720 and 80% of what
  the interval can deliver, and the card shows the derived number and the
  interval behind it.
- The cached baseline result kept the old threshold after the fix, so the
  change looked like it had not applied. `BASELINE_ALGO_VERSION` is now 3,
  which forces a recompute.

## 0.1.9

### Added

- RAID health. Software arrays come from `/proc/mdstat` and need nothing:
  level, member count, degraded state and rebuild progress. Hardware arrays
  (MegaRAID, LSI, PERC) come from StorCLI, which needs root, so a systemd
  timer (or a cron entry) collects it and the plugin reads the result.
  Nothing is installed automatically.
- Four RAID thresholds: degraded array, failed drive, rebuild in progress,
  controller temperature. The first two fire on the first sample and push a
  recovery message when they clear.
- Disk detail as one card per mount, with used against total, plus the
  fullest mount named on the disk card.

### Fixed

- A healthy array was reported as degraded. StorCLI prints the state as
  `Optl` in tables, and comparing that against `Optimal` never matched.
- RAID alerts never recovered. The recovery test is `value < limit -
  hysteresis`, which on a 0/1 metric with 5% hysteresis is `0 < -4`. Those
  entries now set `hysteresis_pct: 0`.
- RAID alerts named a process as the cause, so a failed drive came with
  "主因：python3". Attribution now reports the array or drive.
- A finished baseline was thrown away after any gap over three hours, so a
  night with the machine off discarded the recommendation. It is kept and
  marked stale instead; Re-collect clears the mark.
- The gap check only covered the local host, leaving remote baselines stuck
  below the coverage threshold forever.
- A RAID card with no battery showed `NA`; it now reads 无 and is not
  coloured as a warning.

## 0.1.8

- Accept DSH 0.3.0-rc.1: widen `engines.dsh` so the bundle loads on the 0.3 line.


All notable changes to this plugin are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## 0.1.7

### Changed

- The host switcher shows which host is selected with a solid dark pill and
  white text. Before, the only difference was a faint background and a heavier
  weight, which was hard to tell apart at a glance.
- The SSH tag sits on the same line as the host name, sized as a small label
  instead of smaller text, which had been sitting a few pixels low.
- A divider separates the host buttons from Add host, which previously looked
  like one more host.
- The collapse marker is a 7px CSS dot instead of the ● glyph. Glyph size
  follows the font, so it looked oversized and heavy in the dark theme.

### Fixed

- The current host's row in the overview was highlighted with a near-white
  fallback colour, which turned the whole row white in the dark theme and hid
  the text. It now uses a translucent overlay that works in both themes.

## 0.1.6

### Fixed

- Sampling ran at twice the configured interval. A host configured for 60
  seconds sampled every 120; one configured for 180 sampled every 240. The
  scheduler recorded the sample start time, then the collector recorded it
  again when the sample finished, so the next beat always looked too early and
  was skipped. The collector no longer touches that timestamp.
- The first sample after start no longer doubles up. The start time is aligned
  one interval back, so the first beat lands exactly on schedule instead of
  sampling twice or waiting two beats.

### Added

- Each scheduler beat logs its real interval next to the requested one, for the
  first ten beats and every tenth after that. This is what made the doubled
  interval visible.

## 0.1.5

### Fixed

- Baseline coverage is computed from the interval actually recorded, not the
  configured one. A host configured for 60 seconds that samples every 120
  seconds produced 726 samples in 24 hours and a coverage of 50%, which read
  as an interruption and kept the baseline from ever finishing. The same data
  now reads as complete.
- Baseline and threshold tables keep every cell on one line. On a phone, "CPU
  usage" and the Apply button were splitting across two lines.

### Added

- Scheduling diagnostics. When a host is skipped, the reason and how long it
  has been are logged, and each host reports how long its last sample took.
  This is what shows why a 60-second host samples every 120 seconds.

## 0.1.4

### Added

- Collect again is always available while collecting, not only when coverage
  is short. Someone who changes what the machine does mid-window can start over
  without waiting the full 24 hours.
- Collecting again asks for confirmation and says it discards the current
  progress.

### Changed

- An interrupted sampling window restarts when a single gap exceeds three
  hours, or when all gaps together exceed five hours. A short stop leaves
  coverage above 87%, so restarting would only discard data.
- Gaps are recognised by comparing them with the median sampling interval, not
  with a fixed number. Restarting the Host twenty times a day, a minute each,
  adds up to nothing; before this change those restarts counted as hours of
  downtime and triggered a pointless restart.

### Fixed

- `day.test.js` asserted that the UTC date and the local date differ for one
  instant. That is true in UTC+8 and impossible in UTC, which is what CI runs,
  so the suite failed there and passed here. It now checks what it means to
  check, and the baseline and trend fixtures name their files by local date
  instead of UTC date.

## 0.1.3

### Added

- The baseline card offers "Collect" while still collecting, whenever the
  sampling window has closed but coverage is too low. Previously the card said
  "consider collecting again" with no button to press, and stayed there.
- On start, the plugin checks the gaps between recorded samples. A gap longer
  than three hours means sampling was interrupted, and the baseline window
  restarts from now. An interruption under three hours keeps coverage above
  87%, so restarting would only throw away collected data.

### Changed

- The "updated at" line shows local time. It used to print the UTC part of the
  record timestamp, so it read eight hours behind in UTC+8.

### Fixed

- Tests that read real `/proc` and `nvidia-smi` are replaced with fixed
  samples. They passed on a machine with GPUs and failed on CI runners without
  them.

## 0.1.2

### Added

- Deleting a host asks for confirmation in the panel, listing what goes with it:
  samples, incident snapshots, alert state and push history. The previous
  `window.confirm` was easy for mobile browsers to swallow and could not say
  what would be lost.

### Changed

- Memory card uses `MemTotal - MemAvailable`, the same figure as alert
  thresholds and the trend chart. The process attribution total moved to the
  hover text.
- The "Memory usage TOP" headings now say "of host", so the denominator is
  explicit: the whole machine, not the sum of the rows.
- Swap and inode labels dropped the redundant word "usage".

### Fixed

- The edit form showed default values instead of the host's real connection
  settings, because the host list never returned them.
- The Cancel button sat in the form header; it now follows Save.
- Table headers wrapped on narrow screens, so "Last sample" became two lines.
- Status dots were squashed into ellipses inside the narrow flex cell.
- "Last sample" values wrapped between the number and the unit.
- The actions column is centred, matching its buttons.

## 0.1.1

### Added

- Edit a host from the overview table. The display name, sampling interval and
  enable state can change for every host; connection settings can change for
  SSH hosts, and are tested before saving.
- GPU column in the host overview, showing the busiest card's utilisation.
- GPU utilisation card in the overview, averaged across all cards.
- Memory card states total and available, instead of the attribution basis.

### Changed

- A host now has a display name separate from its directory name. Renaming
  changes what the dashboard and alerts call the host; the data directory and
  the `name` field stay as they were when the host was added.
- The overview network card is gone. Network metrics are still collected and
  still charted.

### Fixed

- Clicking "Add host" while editing a host closed the form instead of opening
  a blank one.
- Host switcher buttons could break between the host name and the SSH tag.
- Changing a host's interval reported the old value until the next restart.

## 0.1.0

First release of this repository. It starts from `dsh-server-monitor` 0.0.6 and
adds multi-host monitoring. It installs alongside the original plugin rather
than replacing it: package name, patch entry id, locale namespace, route
prefix, data directory, sidebar key and agent tool names all differ, so both
can run on the same machine.

### Added

- Host abstraction. Every collector reads through a `Host` object, so the same
  parsing code serves the local machine and remote machines over SSH.
- Remote monitoring over SSH with one batched script per sample. Nothing is
  installed on the monitored machine; it needs `sh`, `awk` and `df`.
- Per-host data directories, alert state machine and daily push quota, so one
  noisy host cannot use up the quota another host needs.
- Dashboard host switcher, host overview table, and an add form that tests the
  connection before saving. Deleting a remote host removes its history.
- `multi_server_status` and `multi_server_incidents` agent tools, both able to
  name a host.

### Changed

- Local sampling stays at 60 seconds. Remote hosts default to 120 seconds
  because the probe forks once per sample, about one second of CPU on a
  4-core machine.
- `enablePss` now defaults to `false`. Reading `smaps_rollup` needs root, and a
  non-root collector was silently falling back to RSS anyway. The dashboard
  states which figure it shows.
- Existing installs keep their data: root-level metrics, incidents and state
  are copied into `hosts/<name>/` once. The copy leaves the source in place,
  so the original plugin keeps working.

### Fixed

- Metrics and baseline files were selected by UTC date while being written by
  local date, so a window crossing midnight read one day too few or too many.
- A process that reused a pid inside a sampling window produced a negative CPU
  delta.
- Remote GPU memory was attributed to `proc:unknown` because the probe
  collapsed containers to a single process.
- Remote sampling read the baseline snapshot twice, so CPU was always null.
- The sampling window came from the local clock while the counters came from
  the remote host.
- A host added at runtime had no data directory and failed to write its first
  sample.
- A probe that exited non-zero lost all its output over SSH. `nvidia-smi`
  writes its error to stdout and exits 0, so a machine with the package
  installed but no loaded driver broke collection entirely.

### Known limitations

- Remote hosts do not learn their own thresholds yet; they use the global set.
- Collection only runs while the DSH Host runs.
- A host that stops answering is marked in the overview table but does not
  push its own alert.

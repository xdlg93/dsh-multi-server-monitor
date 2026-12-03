# Changelog

All notable changes to this plugin are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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

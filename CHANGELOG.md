# Changelog

All notable changes to this plugin are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - unreleased

First release of this repository. It starts from `dsh-server-monitor` 0.0.6 and
adds multi-host monitoring, so it installs alongside the original plugin
instead of replacing it.

### Added

- Host abstraction: every collector reads through a `Host` object, so the same
  code serves the local machine and remote machines over SSH.
- Remote monitoring over SSH with a single batched script per sample. Nothing
  is installed on the monitored machine.
- Per-host data directories, alert state and daily push quota, so one host
  cannot exhaust another's budget.
- Dashboard host switcher, host overview table and an add/test/delete form.

### Changed

- Local sampling stays at 60 seconds; remote hosts default to 120 seconds
  because the remote script forks once per process.
- `enablePss` now defaults to `false`. Memory attribution uses RSS unless the
  collector runs as root, and the dashboard states which figure is shown.

<!-- Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0. -->

# Fleet Agent

`fleet-agent` is Fleet Monitor's agent: it samples its machine every 10 seconds (CPU, memory, swap,
disks, network, temperatures, GPU, top processes) and pushes the samples to a `fleet-hub`, which
Fleet's Machines view reads. It is **monitor-only**: it never accepts commands, and the hub's answer
to a push carries nothing but the push interval. The protocol is in
[contracts/monitor-agent.md](contracts/monitor-agent.md).

Every request after joining is signed with the agent's own Ed25519 key, which never leaves the
machine. The agent talks to the hub over `https://` only; plain `http://` is refused unless the hub
is on this machine (`localhost`, `127.0.0.1`, `::1`) or `--allow-http` was given at join.

**The hub URL must be an origin root** (`https://monitor.example.com`), with no path prefix: the
signature covers the request's path, so a reverse proxy that serves the hub under a prefix and
strips it would make every signed request fail to verify.

## Commands

```sh
fleet-agent join --hub <url> --token <fj_…> [--name <id>] [--state <dir>] [--allow-http]
fleet-agent run [--state <dir>] [--root /host] [--hub <url> --join <fj_…> [--name <id>]]
fleet-agent install [--yes] [--state <dir>] [--system]
fleet-agent uninstall [--yes] [--purge] [--state <dir>]
fleet-agent status [--state <dir>]
fleet-agent --version
```

Exit codes: 0 done, 1 failed, 2 a usage error.

### Join

The hub's admin mints a join token (`fleet-hub join-token`, or "Add a server" in Fleet). A token is
single-use and expires (an hour by default). Then, on the machine:

```sh
sudo fleet-agent join --hub https://monitor.example.com --token fj_…
```

`join` makes a new key pair, writes the state file, and enrolls the public key with the hub. The
agent's id is `--name`, else the host name with anything outside `[A-Za-z0-9_.+-]` turned into `-`;
the hub may fix a name in the token. Errors come from the hub as one message (an unknown, used and
expired token all read the same), or `name_taken`.

Joining again (with a new token) replaces the identity in the state folder. A running agent that was
revoked notices the new state within a minute and starts pushing again, without a restart.

### Run

`fleet-agent run` samples and pushes until it is stopped (SIGINT / SIGTERM). With `--hub` and
`--join`, it joins first when the state folder has no finished join, which is how the Docker image
starts with one command. Without a join, `run` exits 1 and says so.

- **Pushes** go every `pushIntervalS` seconds (the hub's answer; 10 by default).
- **When the hub can't be reached**, samples are kept in memory for up to an hour (older ones are
  dropped) and replayed in order once it answers again, at most 360 samples a request. Retries back
  off from 5 seconds, doubling to 5 minutes, with ±20 % jitter.
- **If the hub revokes the agent** (or no longer knows it), the agent stops pushing, writes why to
  its status file, and waits for a new `join`. It never re-enrolls by itself. It keeps running
  instead of exiting, so a service manager doesn't restart it against the hub in a loop.
- A probe that fails leaves its field empty or null and logs at most once every 10 minutes; it never
  stops the agent.

The agent logs to stderr: the journal under systemd, `/Library/Logs/fleet-agent.log` under launchd.

### Status

```sh
fleet-agent status
```

prints the agent id, the hub, the last push's result, the number of buffered samples, and why the
agent stopped pushing if it did. It reads `status.json`, which holds no secret, so any user can run
it. Without `--state`, it looks in this user's folder, then in the system one. It exits 1 when
there's no status or pushing stopped.

## The state folder

| OS      | Run as root / an administrator             | Otherwise                                                       |
| ------- | ------------------------------------------ | --------------------------------------------------------------- |
| Linux   | `/var/lib/fleet-agent`                     | `$XDG_DATA_HOME/fleet-agent`, else `~/.local/share/fleet-agent` |
| macOS   | `/Library/Application Support/Fleet Agent` | `~/Library/Application Support/Fleet Agent`                     |
| Windows | `%ProgramData%\Fleet Agent`                | `%LOCALAPPDATA%\Fleet Agent`                                    |

`--state <dir>` overrides it. The folder holds:

- `agent.json`, mode 0600: the agent id, the hub's URL, the private key (PKCS8, base64url), whether
  plain http was allowed, and whether the join finished. It is written before enrolling (so a folder
  that can't be written fails before the single-use token is spent) and again after. **Whoever can
  read it can push as this agent.** On Windows, `install` limits the folder to LocalService, SYSTEM
  and Administrators.
- `status.json`: what `status` prints. No secret.

`uninstall` leaves the folder (and so the identity) in place unless `--purge`.

## Install as a service

`install` needs root (`sudo`) or an elevated shell, the compiled `fleet-agent` binary, and a
finished join in the system state folder (or `--state`). It prints exactly what it will write (each
file's full content) and run, then asks `[y/N]`; `--yes` skips the question. `uninstall` reverses
it.

```sh
sudo fleet-agent join --hub https://monitor.example.com --token fj_…
sudo fleet-agent install
```

- **Linux (systemd):** the binary goes to `/usr/local/bin/fleet-agent`; a system user `fleet-agent`
  is created (`useradd --system`) when missing and owns the state folder;
  `/etc/systemd/system/fleet-agent.service` runs `fleet-agent run --state <dir>` as that user with
  `ProtectSystem=strict`, `ReadWritePaths=<state>`, `NoNewPrivileges=yes`, `PrivateTmp=yes`,
  `Restart=always`; it is enabled and started.
- **macOS (launchd):** the binary goes to `/usr/local/bin/fleet-agent`; the LaunchDaemon
  `/Library/LaunchDaemons/dev.brainwires.fleet-agent.plist` runs it as root with `KeepAlive`, and is
  bootstrapped into the system domain.
- **Windows (Task Scheduler):** the binary goes to `%ProgramFiles%\Fleet Agent\fleet-agent.exe`; the
  state folder's ACL is limited as above; the task XML is written next to the binary
  (`fleet-agent-task.xml`, UTF-16) and registered with
  `schtasks /Create /XML <file> /TN "Fleet Agent" /F`, then started with `schtasks /Run`. The task
  starts at boot (BootTrigger) as LOCAL SERVICE (`S-1-5-19`, RunLevel LeastPrivilege), with no time
  limit, restarts every minute on failure (up to 999 times), ignores a second instance, and runs on
  battery. `uninstall` runs `schtasks /End` then `schtasks /Delete /F`. It is a scheduled task
  rather than a Windows service because a compiled Deno binary can't answer the Service Control
  Manager.

  **Not verified yet:** whether LOCAL SERVICE can read the performance counters and CIM classes the
  Windows probes use. If the samples come back empty, reinstall with `install --system` (Windows
  only), which runs the task as SYSTEM (`S-1-5-18`) instead.

## Docker (`--root /host`)

On a Linux host, the agent can run in a container that sees the host:

```sh
docker run -d --name fleet-agent --restart unless-stopped --pid host --network host \
  -v /:/host:ro -v fleet-agent:/var/lib/fleet-agent \
  ghcr.io/brainwires/fleet-agent --root /host --hub https://monitor.example.com --join fj_…
```

`--root /host` reads every `/proc`, `/sys` and `/etc` file under `/host`, so the samples are the
host's (with `--pid host` for its processes and `--network host` for its interfaces), and keeps only
the disks mounted under `/host`, reported with the prefix stripped (`/host/srv` is `/srv`). The host
name comes from `/host/etc/hostname`. The `fleet-agent` volume keeps the identity, so the token is
only used on the first start.

The image (`ghcr.io/brainwires/fleet-agent`, multi-arch amd64 and arm64, tagged with the release's
version and `latest`; built from `monitor/agent/Dockerfile`) runs the compiled agent as root inside
the container, which only reads the host (the mount is read-only). Options alone mean `run`, as
above; a command runs as given:

```sh
docker exec fleet-agent fleet-agent status
docker run --rm ghcr.io/brainwires/fleet-agent --version
```

To join again (after a revoke), stop the container, run
`docker run --rm -v fleet-agent:/var/lib/fleet-agent ghcr.io/brainwires/fleet-agent join --hub … --token fj_…`
(add `--name` to keep the id) and start it again; or remove the volume and start it with a new
`--join`. Without `--root`, the agent in a container reports the container's own view: its
processes, its network, and its volumes as disks.

**Disks on Linux** are the rows of `df -kPa` without pseudo and virtual filesystems (tmpfs, overlay,
squashfs, proc, sysfs, cgroup and the like), whose mount point is a directory (a container's file
bind mounts such as `/etc/hosts` are not disks), one per device: the first mount of a device wins,
so bind mounts and subvolumes don't count it twice.

## What each OS reports and needs

None of the probes need root.

| Field        | Linux                                                     | macOS                                      | Windows (one PowerShell, CIM)      |
| ------------ | --------------------------------------------------------- | ------------------------------------------ | ---------------------------------- |
| CPU, cores   | `/proc/stat` deltas, all and each core                    | `top -l 1 -n 0` "CPU usage"; no per-core   | Processor perf counters, each core |
| load         | `/proc/loadavg`                                           | `sysctl vm.loadavg`                        | null                               |
| memory       | `/proc/meminfo` (MemAvailable)                            | `sysctl hw.memsize` + `vm_stat`            | Win32_OperatingSystem              |
| pressure     | `/proc/pressure/memory` some avg10, else null             | `memory_pressure -Q` (100 − free %)        | null                               |
| swap         | `/proc/meminfo`                                           | `sysctl vm.swapusage`                      | Win32_PageFileUsage                |
| disks        | `df -kPa`, local real filesystems, one per device         | `df -kP -l`, without system helper volumes | Win32_LogicalDisk, fixed disks     |
| network      | `/proc/net/dev` deltas, without lo, docker, veth, bridges | `netstat -ibn` deltas, real interfaces     | TCP/IP interface perf counters     |
| temperatures | thermal zones and hwmon                                   | none yet                                   | none yet                           |
| GPU          | `nvidia-smi` when present (2 s timeout)                   | none yet                                   | none yet                           |
| processes    | `/proc/[pid]/stat` + `statm` deltas                       | `ps -A -o pid,%cpu,rss,comm`               | Process perf counters              |

Processes are the top 10 by CPU plus any in the top 10 by memory, by the **executable's base name
only**: never a path or a command line. A process's CPU is a percent of one core.

Costs: on macOS, `top` takes about a second of wall time per sample (a few tens of ms of CPU); it
runs in the sampler, never on the push path. `ps`'s CPU figure is a decaying average, used only for
processes. On Windows, PowerShell starts once and stays; it is restarted when it exits or takes more
than 5 seconds to answer.

**Permissions** (what the binary is compiled with, `deno task agent:compile`): read and write files
(the probes' files, the state folder, and for `install` the service files and the binary), network
(the hub), the host name and user id, a few environment variables (`HOME`, `XDG_DATA_HOME`,
`LOCALAPPDATA`, `USERPROFILE`, `ProgramData`, `ProgramFiles`), and running only the probes' and the
service managers' programs (`df`, `getconf`, `nvidia-smi`, `sysctl`, `top`, `vm_stat`,
`memory_pressure`, `netstat`, `ps`, `sw_vers`, `powershell`, `fltmc`, `id`, `useradd`, `userdel`,
`chown`, `systemctl`, `launchctl`, `schtasks`, `icacls`). `deno task agent` runs it from source with
the same grants.

The release binaries (`monitor/compile.sh`) narrow the programs to each OS's own: macOS `df`,
`sysctl`, `top`, `vm_stat`, `memory_pressure`, `netstat`, `ps`, `sw_vers`, `launchctl`; Windows
`powershell`, `fltmc`, `schtasks`, `icacls`. **The Linux binary is compiled with every permission**
(`--allow-all`): Deno refuses any read under `/proc` or `/sys` ("Requires all access") unless the
program has all of them, and the Linux probes read `/proc/stat`, `/proc/meminfo`, `/proc/[pid]/stat`
and the thermal zones. For the same reason, `deno task agent` on Linux can only sample through
`--root` (where the paths start with the root, not `/proc`).

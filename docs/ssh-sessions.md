# Persistent SSH terminal sessions

When you open a terminal on an SSH project in hvir—whether it is Claude Code, Codex, or an
ordinary shell—hvir runs it inside an isolated `tmux` server on the remote host. Your agent
and its child tools keep running when Wi-Fi drops, your laptop sleeps, SSH disconnects, or you
quit and restart hvir. When the SSH connection returns, hvir reattaches to the exact same
remote process instead of starting a second one.

**Local terminals are unchanged.** Local projects always use direct PTYs with zero `tmux`
probes, executables, or sockets, whether or not `tmux` is installed on your machine.

---

## Supported hosts and `tmux` prerequisites

| Requirement | Supported configuration |
| --- | --- |
| Remote SSH host OS | Linux (`x86_64`, `arm64`) and modern macOS (`arm64`, `x86_64`) |
| Minimum `tmux` version | **`tmux >= 3.4`** (older stock packages such as Ubuntu 22.04's `3.2a` are unsupported) |
| Required `tmux` capabilities | `allow-passthrough`, `extended-keys`, `extended-keys-format csi-u`, `focus-events`, `set-titles`, `window-size latest`, `remain-on-exit`, `capture-pane -p -e -J`, session `@hvir_*` options |
| Executable discovery | Remote `PATH`, then `/opt/homebrew/bin/tmux`, `/usr/local/bin/tmux`, and `/usr/bin/tmux` |
| Terminfo | `tmux-256color` (falls back to `xterm-256color`; refuses launch if neither exists) |
| Isolated socket path | `/tmp/hvir-<uid>/tmux.sock` (verified user-owned `0700` directory, never a symlink) |

- **No silent fallback.** If `tmux >= 3.4`, terminfo, or the private socket directory is
  missing or unsafe, SSH terminal launch fails with an actionable error naming the missing
  prerequisite. hvir never silently falls back to a raw SSH PTY.
- **No automatic installation or policy changes.** hvir does not install `tmux`, upgrade
  packages, escalate privileges, or modify host logout or temporary-storage settings.
- **Personal `tmux` stays untouched.** hvir always launches `tmux -f /dev/null -S /tmp/hvir-<uid>/tmux.sock`.
  It never reads `~/.tmux.conf`, modifies your personal `tmux` server, or adopts unrelated
  `tmux` sessions.

---

## Logout policy, temporary storage, and truthful process-loss limits

Remote process survival depends on your SSH host's operating system policy:

- **macOS SSH hosts:** Closing the last SSH connection leaves `/tmp/hvir-<uid>/tmux.sock` and
  running remote sessions alive.
- **Linux hosts with `KillUserProcesses=no`:** Remote sessions and `/tmp/hvir-<uid>/tmux.sock`
  survive even when `Linger=no` causes `systemd-logind` to remove `/run/user/<uid>` after your
  last SSH connection closes.
- **Linux hosts with `KillUserProcesses=yes` and `Linger=no`:** `systemd-logind` terminates
  user processes when the last SSH session ends. Enable lingering once on the remote host if
  you want SSH work to survive after all SSH connections close:

  ```sh
  loginctl enable-linger "$USER"
  ```

- **Temporary-directory cleanup (`/tmp`):** Some Linux distributions run `systemd-tmpfiles`
  age-based cleanup on `/tmp` (for example, pruning idle files after 10 days). If host policy
  removes `/tmp/hvir-<uid>/tmux.sock`, hvir can no longer reattach to those sessions.
- **What cannot survive:** Host reboot, power loss, OOM/SIGKILL, a `tmux` server crash or
  manual `kill-server`, and host cleanup policy destroy remote processes. hvir never claims
  process survival across those events; after reconnection it reports confirmed process loss
  so you can use exact harness resume or start fresh.

---

## Detach versus explicit termination

hvir separates **detaching your view** from **terminating the remote process**:

| Action or event | Remote `tmux` session | hvir record |
| --- | --- | --- |
| Wi-Fi drop, laptop sleep, SSH disconnect | Keeps running | Retained as **unknown** until host reconnects |
| Quit or restart hvir, reload window, switch workspaces | Keeps running | Retained and reconciled when host connects |
| Recovery **Not now** / Escape | Keeps running | Protected while live, unknown, or termination-pending |
| Explicit terminal close (host connected) | Terminates exact owned session | Removed once termination is confirmed |
| Explicit terminal close (host offline) | Unchanged until reachable | Retained as **termination pending** until settled |
| Confirmed workspace close | Requests termination of that workspace's SSH sessions | Unsettled offline sessions stay visible as **termination pending** |
| Missing worktree dismissed by Git discovery | Keeps running (catalog dismissal never kills work) | Remains reachable in **Sessions** until resolved |
| Project or host removal | Prompts if live, unknown, or pending-termination sessions exist | Confirmed termination removes records; offline records require explicit resolution or abandonment |

- **No client-imposed expiry:** A disconnected hvir client never sets an automatic timeout
  that kills running remote work.
- **Escaped background daemons:** Explicit termination kills the exact owned `tmux` session
  and its controlling PTY process group. Processes that deliberately daemonize out of the
  session (for example via `setsid` or double-fork) are outside hvir's termination boundary.
- **Different hvir installations:** Each hvir installation/channel uses its own durable
  ownership lineage (`ownerLineage`). Another hvir instance cannot adopt or terminate sessions
  owned by a different installation.

---

## Disconnected, reconnecting, and unresolved controls

hvir distinguishes transport availability from remote process state:

- **Disconnected / remote state unknown:** While SSH is offline, hvir does not claim the
  remote process is still running or exited. Terminal input is disabled and rejected rather
  than queued for replay.
- **Reconnecting and automatic reattachment:** On startup, hvir loads retained SSH records as
  unknown without opening SSH connections eagerly. Once you connect the host, hvir reconciles
  retained sessions and automatically reattaches visible or actively demanded terminals.
- **Sessions view:** Opening or hovering **Sessions** is passive—it never opens SSH
  connections or triggers authentication. Choosing **Reconnect** or **Interact** connects and
  attaches only the selected session without launching a replacement process.
- **Termination pending:** If you close a persistent SSH terminal while offline (or if
  termination acknowledgement is interrupted), the row stays visible with **Reconnect &
  terminate** and **Forget from hvir** controls so unresolved remote work is never silently
  forgotten.
- **Exact harness recovery after confirmed loss:** Only after a reachable host confirms the
  remote process exited or is absent does hvir offer exact provider **Resume** (using
  provider-owned conversation persistence) or explicit fresh launch. Reattaching to a live
  surviving process never requires your current launch profile revision to match.

---

## Terminal history, fidelity, and attention limits

- **Bounded scrollback hydration:** The isolated remote `tmux` server retains up to **5,000
  lines** per pane. When hvir reattaches, it allocates a fresh native terminal state and
  hydrates up to **2,000 lines / 1 MiB** of normal-screen scrollback above the current
  viewport. If remote output exceeded those limits while detached, hvir discloses truncation
  explicitly without implying process exit.
- **Continuous remote progress:** Even if a remote command produces heavy output with no
  attached client or under local backpressure, `tmux` continues draining the pane so the
  remote workload does not stall.
- **Terminal features:** Alternate-screen applications, live resizing (`window-size latest`),
  OSC 0/2 titles, CSI-u modified keys (such as `Shift+Enter`), bracketed paste, OSC 8 links,
  and live OSC 52 clipboard writes work across reattachment. Historical bells, OSC 52
  clipboard writes, terminal replies, and previously submitted input are never replayed during
  hydration; OSC 52 clipboard reads remain refused.
- **Attention across disconnects and restarts:** Within the same hvir application lifetime, an
  armed turn pauses its idle timer while disconnected (no false offline **Ready** or live
  **Working** claim) and raises **Ready** once after reattachment if the turn finished quietly
  during the outage. After quitting and restarting hvir, unavailable in-memory turn history
  starts quiet rather than fabricating **Working**, **Ready**, or bells from scrollback.
- **Staged SSH image pastes:** Once an image path is inserted into a surviving persistent SSH
  terminal, its private staged PNG remains readable across disconnects and hvir restarts
  within the existing **24-hour** and per-host **16-image / 64-MiB** bounds until the session
  ends or expires.

---

## `hvir-agent` access from surviving sessions

Persistent SSH terminals always receive a stable private `PATH` prefix and
`HVIR_AGENT_DISCOVERY` pointer at launch—even if **Agent Access** is Off or temporarily
unavailable when the terminal starts:

- While disconnected or while **Agent Access** is Off, `hvir-agent` returns a bounded,
  plain-language unavailability error.
- When you reconnect, restart hvir, upgrade hvir within the supported client contract, or
  switch **Agent Access** from **Off** to **On**, hvir automatically publishes a fresh
  forwarded socket and discovery pointer so already-running remote agents regain access
  without restarting or opening a new terminal.
- Expired connection generations and revoked grants are never resurrected across reconnects or
  toggles, and interrupted post-dispatch requests report uncertainty rather than replaying.
- Remote cached client binaries remain bounded by per-session leases (up to 3 revisions /
  48 MiB total). If long-lived sessions hold all three client revisions simultaneously, new
  bridge preparations report bounded capacity unavailability without blocking normal SSH
  terminals.
- **macOS remote hosts with desktop hvir also installed:** macOS login shells run
  `/usr/libexec/path_helper`, which places `/usr/local/bin` ahead of inherited `PATH` entries.
  If the remote Mac also has desktop hvir's `/usr/local/bin/hvir-agent` installed, bare
  `hvir-agent` resolves that local launcher instead of the forwarded remote client; invoke
  `"$(dirname "$(dirname "$HVIR_AGENT_DISCOVERY")")/bin/hvir-agent"` to target the persistent
  SSH bridge directly.

---

## Manual inspection, attachment, and cleanup

If your host was unreachable during cleanup, you deleted hvir's local state, or you want to
inspect hvir-owned remote sessions directly over ordinary `ssh`, target hvir's isolated
socket explicitly:

```sh
# List hvir-owned sessions and their markers
tmux -f /dev/null -S "/tmp/hvir-$(id -u)/tmux.sock" list-sessions \
  -F '#{session_id} #{session_name} lineage=#{@hvir_owner_lineage} id=#{@hvir_session_id} dead=#{pane_dead}'

# Attach directly to inspect or interact with one session (detach with Ctrl-b d)
tmux -f /dev/null -S "/tmp/hvir-$(id -u)/tmux.sock" attach-session -t '$0'

# Terminate one exact session (replace $0 with the target session_id)
tmux -f /dev/null -S "/tmp/hvir-$(id -u)/tmux.sock" kill-session -t '$0'
```

Avoid running `kill-server` unless you intentionally want to terminate **all** hvir-owned
persistent SSH sessions for your user account on that host. Your personal `tmux` server is on
a separate socket and is unaffected.

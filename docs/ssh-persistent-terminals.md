# SSH persistent terminals contract

This document is the architectural contract and child handoff specification for SSH-only
persistent terminals ([ADR-097](adr/ADR-097-ssh-persistent-terminals-via-tmux.md),
[ADR-098](adr/ADR-098-persistent-ssh-native-terminal-hydration-and-effects.md), and
[ADR-099](adr/ADR-099-surviving-ssh-agent-bridge-discovery-and-leases.md)). It defines the
prerequisites, seams, ownership rules, lifetime invariants, bounds, dependency directions,
worked lifecycle proofs, child handoffs, and real-host closure matrix governing `#1082`–`#1087`.

Local terminals are strictly out of scope: `LocalHost` retains direct PTYs, existing lifetimes,
and exact harness recovery with zero tmux probes, executable invocations, wrappers, or sockets.

---

## 1. Supported hosts, prerequisites, and host policy

### Supported OS and minimum tmux capabilities

| Property | Contract |
| --- | --- |
| Supported SSH host OSes | Linux (`x86_64`, `arm64`) and modern macOS (`arm64`, `x86_64`) |
| Minimum tmux version | **`tmux >= 3.4`** (older stock builds such as Ubuntu 22.04's `3.2a` are unsupported) |
| Required capabilities | `-f /dev/null`, `-S <socket>`, `allow-passthrough`, `extended-keys` + `extended-keys-format csi-u`, `focus-events`, `set-titles`, `window-size latest`, `remain-on-exit`, `capture-pane -p -e -J`, `if-shell -t <target> -F`, session `@hvir_*` user options |
| Executable discovery order | Remote `PATH` (`command -v tmux`), then `/opt/homebrew/bin/tmux`, `/usr/local/bin/tmux`, `/usr/bin/tmux` |
| Terminfo requirement | `tmux-256color` (inner pane `default-terminal`) and `xterm-256color` (outer SSH attachment `TERM`); if `tmux-256color` is absent from terminfo, probe falls back to `xterm-256color` or fails with actionable terminfo refusal if neither exists |
| Client/server version mismatch | If an existing server on hvir's socket reports a protocol mismatch or unsupported version/capabilities on probe, fail closed with an actionable error explaining that the stale remote tmux server must be stopped before launching new sessions |

Non-interactive macOS SSH commonly omits `/opt/homebrew/bin` and `/usr/local/bin` from `PATH`.
Explicit fixed-path discovery avoids requiring interactive shell profiles while keeping probes
bounded inside SSH control capacity.

### Isolated private socket storage

- **Socket path:** `/tmp/hvir-<uid>/tmux.sock` (on macOS `/tmp` resolves to `/private/tmp`;
  typical path length is 24–32 bytes, well below macOS's 104-byte `sun_path` limit).
- **Directory verification:** `/tmp/hvir-<uid>` must be a real directory (not a symlink), owned
  by the authenticated remote UID, with mode `0700`. Unsafe ownership, symlink substitution, or
  unexpected mode fails closed without modifying or deleting the foreign object.
- **Why `/tmp/hvir-<uid>` instead of `$XDG_RUNTIME_DIR` or `$TMPDIR`:**
  - On headless Linux with `Linger=no`, closing the last SSH connection triggers
    `systemd-logind` to stop `user@<uid>.service` and delete `/run/user/<uid>`
    (`$XDG_RUNTIME_DIR`), destroying any tmux socket stored there even when
    `KillUserProcesses=no` keeps the tmux process alive.
  - On macOS, `$TMPDIR` (`/var/folders/.../T/`) averages 49+ bytes and causes nested Unix
    socket paths to overflow macOS's 104-byte `sun_path` limit (`File name too long`).
- **Server isolation:** Every tmux invocation uses `<resolved-tmux> -f /dev/null -S <socket>`.
  User `~/.tmux.conf`, personal tmux sockets/servers, and ambient `$TMUX` variables are never
  read, modified, or adopted. Namespace isolation separates personal sessions from hvir
  sessions; it is not OS confinement from other processes running under the same remote account.

### Last SSH connection close, logout policy, and truthful process-loss boundaries

| Event | Expected outcome | Ownership |
| --- | --- | --- |
| Last SSH connection closes on macOS (`sshd`) | Remote tmux server and child processes continue advancing | Verified on macOS |
| Last SSH connection closes on Linux (`KillUserProcesses=no`) | Remote tmux server and child processes continue advancing; `/tmp/hvir-<uid>/tmux.sock` survives even when `Linger=no` removes `/run/user/<uid>` | Verified on Linux |
| Last SSH connection closes on Linux (`KillUserProcesses=yes`, `Linger=no`) | `systemd-logind` terminates session processes on logout | User-owned host prerequisite: enable `loginctl enable-linger <user>` |
| Host `/tmp` age cleanup (e.g. `systemd-tmpfiles` `q /tmp 1777 root root 10d`) | Long-idle sockets in `/tmp` may be pruned by host policy | Documented host limit; user-owned policy |
| Full account logout, host reboot, power loss, OOM/SIGKILL, or tmux server crash | Remote process loss (truthfully reported as confirmed absence/loss after reconnect) | Never claimed as survival |

hvir probes tmux executable availability, version (`>= 3.4`), terminfo, and private socket
directory safety. hvir may surface informational Linux `Linger`/`KillUserProcesses`
diagnostics when readable, but **never** installs tmux, escalates privileges, or mutates
`logind` or `tmpfiles` configuration. Missing or unsupported prerequisites produce an
actionable refusal naming the missing requirement; persistent launch never falls back to a raw
SSH PTY.

---

## 2. Persistence seam and terminal-lifecycle publication

### Optional SSH-only capability port on `ProjectHost`

`ProjectHost` exposes one narrow optional capability port, matching the existing `streamLocal`
boundary:

```ts
export interface ProjectHost {
  readonly persistentTerminals?: PersistentTerminalPort
  // ... existing members unchanged
}
```

- **`LocalHost`:** Leaves `persistentTerminals` `undefined`. Performs zero tmux probes,
  executable invocations, or socket operations.
- **`SshHost`:** Exposes `persistentTerminals` backed by a private collaborator under
  `src/main/project-host/` (owning tmux discovery, command composition, option setup, exact
  incarnation targeting, capture, and attachment transport). `SshHost` retains host identity,
  authentication, connection state, capability caching, and transport-pool admission.
- **Transport pool roles:** Bounded tmux commands (`probe`, `create`, `query`, `capture`,
  `terminate`) run on **control transports** within finite control capacity. Long-lived
  `attach` streams run on **terminal transports** and charge terminal capacity until physical
  closure. Auxiliary transport loss is contained to its pinned attachments and does not dispose
  unrelated sessions or the logical host.
- **No `SshHost` downcasts:** Application consumers depend only on `ProjectHost` and
  `PersistentTerminalPort`.

#### `PersistentTerminalPort` operations and disposal semantics

| Method | Semantics & revocation |
| --- | --- |
| `probe(signal)` | Bounded capability check (`tmux >= 3.4`, path, terminfo, private socket dir). Cached per host connection generation; returns typed available/unavailable diagnostic without mutating host policy. |
| `create(spec, signal)` | Accepts durable `launchOperationId`, `ownerLineage`, `terminalId`, `incarnation`, provider-composed `file`/`args`, per-session `env`/`unsetEnv`/`pathPrefix`, `cwd`, and initial `cols`/`rows`. Persists in-memory `@hvir_*` markers on the new session. Returns `{ serverPid, serverStartTime, sessionId, paneId, panePid }` or throws/returns uncertain outcome if transport drops after dispatch. Cancellation before remote dispatch aborts cleanly; cancellation after dispatch does not silently destroy an unacknowledged session (reconciled by `#1083`). |
| `queryByLaunchOp(launchOperationId, signal)` | Queries isolated server `list-sessions` for exact `@hvir_owner_lineage` + `@hvir_launch_op` to reconcile lost create acknowledgements without launching a duplicate. |
| `queryExact(target, signal)` | Validates exact `(serverPid, serverStartTime, sessionId, paneId, incarnation)` and returns `{ status: 'live' \| 'exited' \| 'absent' \| 'mismatch' \| 'unreachable', exitCode?, signal?, title?, alternateScreen?, historySize?, historyLimit? }`. Never creates or respawns a session. |
| `attach(target, opts, signal)` | Atomically verifies incarnation via `if-shell -t <session_id> -F` and opens the ordinary `tmux attach-session` PTY channel first while pausing/buffering incoming attach bytes (`<= 128 KiB`); once registered, runs one atomic single-turn control sequence (`display-message` metadata + `capture-pane -t <pane_id> -p -e -J -S -2000 -E -1` + `refresh-client -t <client_tty>`). Returns a `PersistentTerminalAttachment` carrying `{ hydration, metadata, pty }` where `detach()` closes only the SSH attachment channel (leaving the remote tmux session alive) and `onDetached` is distinct from `onRemoteExit`. Cancellation or stale completion detaches only its own channel. |
| `terminateExact(target, signal)` | Atomically verifies `(serverPid, serverStartTime, sessionId, incarnation)` via `if-shell -t <session_id> -F` and executes `kill-session -t <session_id>`. Returns `'terminated' \| 'already-absent' \| 'mismatch' \| 'uncertain'`. Never kills a mismatched incarnation or unrelated session. |

### Main-owned terminal-lifecycle publisher and subscriber leaf contract

`#1083` introduces two focused modules under main terminal ownership:

1. **Leaf subscriber contract:** `src/main/terminal/terminal-lifecycle-contract.ts`
   - Exports immutable, host-qualified lifecycle event and snapshot types (`TerminalLifecycleEvent`,
     `TerminalLifecycleSnapshot`, `TerminalLifecycleSubscriber`, `TerminalLifecycleSource`).
   - Carries only: `hostId`, `terminalId`, `ownerLineage`, `remoteIncarnation` (opaque hvir
     incarnation token, never raw tmux socket/target strings), `workspaceRoot`,
     `connectionGeneration`, `attachmentGeneration`, and authoritative lifecycle phase
     (`attached`, `detached`, `confirmed-exited`, `confirmed-absent`, `terminated`,
     `termination-pending`, `workspace-removed`, `host-removed`).
   - Carries **no** bridge grants, credentials, raw tmux handles, provider launch policy, or
     session mutation methods.
   - Imports **no** concrete publisher, supervisor, registry, host, provider, or agent-access
     owner (runtime or type-only).
2. **Projection publisher:** `src/main/terminal/terminal-lifecycle-publication.ts`
   - Projects authoritative state transitions from `PtySupervisor` and `TerminalSessionRegistry`
     to registered subscribers.
   - Owns only its subscription set and disposal lifetime; never owns session existence,
     durable identity, bridge state, or image leases.
   - Unsubscribing immediately stops delivery; late events for older generations are rejected
     by consumers using `(remoteIncarnation, connectionGeneration, attachmentGeneration)`.

### Dependency directions and automated enforcement

| Boundary / invariant | Enforcement mechanism | Implementing child |
| --- | --- | --- |
| Supervisor-only PTY & persistent-session authority | Extend `SPAWN_PTY_BAN` in `eslint.config.mjs` to restrict `persistentTerminals` member access to `src/main/pty/pty-supervisor.ts` (and `ProjectHost`/`SshHost` implementation), plus focused lint fixtures proving forbidden callers fail and supervisor passes | `#1082` |
| `ProjectHost` contract independence | Existing `project-host.ts` ESLint rule (`no-restricted-imports` banning concrete `ssh-*` / `local-host` / registry / coordinator imports) | Reused by `#1082` |
| Shared contracts inward-only | Existing `src/shared/**` ESLint rule banning main/preload/renderer/workers/barrels (runtime + `TSImportType`) | Reused by `#1083`, `#1084` |
| Lifecycle leaf & subscriber direction (agent-access) | New focused ESLint rule in `eslint.config.mjs` forbidding `src/main/agent/**` from importing `terminal-lifecycle-publication`, `pty-supervisor`, `session-registry`, or concrete `ssh-*` (runtime + type-only); allowing `terminal-lifecycle-contract`, `pty-contract`, and `project-host`. `#1083` performs the behavior-preserving `AgentApplicationRuntime` leaf-port conversion so the rule holds immediately; `#1085` extends the reverse-direction ban if not already covered | `#1083`, `#1085` |
| Lifecycle leaf & subscriber direction (image paste) | Extend the same lifecycle subscriber ESLint rule (or focused fixture) forbidding `src/main/harness/remote-image-paste*` from importing `terminal-lifecycle-publication`, `session-registry`, or concrete `ssh-*` (runtime + type-only) | `#1086` |
| `SessionsCommandPort` leaf direction | Existing `src/renderer/src/sessions/sessions-command-port.ts` ESLint rule extended with fixtures for new reconnect/Interact/termination command values | Reused/extended by `#1084` |
| Maintained source budgets & runtime cycles | Existing `npm run architecture:check` (`scripts/architecture-hotspots.json`, ADR-040); no budget relaxation or private line-count allowance is authorized | All children |

Where import rules cannot prove behavioral invariants (zero local tmux probes when tmux is
present, crash-safe write ordering before dispatch, late-completion revocation, atomic
incarnation verification, and detached progress), owning-seam unit/integration tests and real
SSH qualification supply the required proof rather than inventing noisy lint rules.

---

## 3. Attachment mode, native Ghostty hydration, and terminal fidelity

### Selected attachment mode: ordinary `tmux attach-session` + bounded hydration

Ordinary `tmux attach-session` is selected over tmux control mode (`-CC`). Live qualification
on Linux (`tmux 3.6`) and macOS (`tmux 3.5a`) confirmed that ordinary attachment meets every
terminal fidelity, flow-control, multi-client resize, and isolation requirement while keeping
rendering strictly behind `libghostty` ([ADR-086](adr/ADR-086-native-terminal-state-and-presentation.md),
[ADR-096](adr/ADR-096-native-terminal-cutover.md)).

#### Required isolated tmux server configuration

Applied once at isolated server creation (before attaching clients):

- `default-terminal` set to the probed remote terminfo: `tmux-256color`, falling back to
  `xterm-256color` when `tmux-256color` is absent from remote terminfo, and failing closed
  with an actionable refusal when neither exists
- `terminal-features`: append `,xterm-256color:RGB`, `,xterm-256color:extkeys`,
  `,xterm-256color:hyperlinks`, `,xterm-256color:clipboard`, `,xterm-256color:sync`
- `terminal-overrides`: append `,xterm-256color:smcup@:rmcup@` (keeps outer `libghostty` on
  its normal screen so native scrollback, mouse-wheel scroll, selection, links, and ADR-094
  search work natively)
- `allow-passthrough on`
- `set-clipboard on` (OSC 52 write forwarding; live qualification verified OSC 52 read
  queries `\x1b]52;c;?\x07` are not forwarded, and main independently refuses all reads)
- `extended-keys always` and `extended-keys-format csi-u` (preserves modified keys such as
  Shift+Enter `\x1b[13;2u` for harnesses regardless of inner `modifyOtherKeys` negotiation)
- `focus-events on`
- `set-titles on` and `set-titles-string '#T'`
- `window-size latest`
- `status off`, `mouse off`, `escape-time 0`
- `history-limit 5000`
- `remain-on-exit on` (preserves `#{pane_dead}`, `#{pane_dead_status}`,
  `#{pane_dead_signal}` when a process exits while detached)
- `destroy-unattached off`, `exit-empty on`

### Native `libghostty` state lifetime and hydration sequence

1. **Fresh native state per SSH attachment generation:** Each SSH attachment generation
   allocates a fresh `libghostty` state in `NativeTerminalSessions` (bound to that attachment
   generation) and disposes it when the attachment detaches, without terminating the remote
   tmux session. Native-host crash containment remains unchanged under ADR-086.
2. **Overlap-safe attach + atomic scrollback capture (`#1082`):** To eliminate an unguarded
   pre-attach capture gap where burst output produced between capture and attach could be
   silently omitted, the SSH backend opens the atomically incarnation-checked
   `tmux attach-session` PTY channel **first** while holding incoming attach bytes in a
   bounded local pre-hydration buffer (**128 KiB**). Once the attachment client registers on
   the isolated server, one atomic single-turn tmux control command collects authoritative
   pane metadata (`historySize`, `historyLimit`, `alternateScreen`, `paneTitle`, `paneDead`,
   `paneDeadStatus`, `paneDeadSignal`), captures normal-screen scrollback strictly above the
   visible viewport (`capture-pane -t <pane_id> -p -e -J -S -2000 -E -1`, capped at **2,000
   lines** and **1 MiB UTF-8 bytes**, **10-second** control timeout), and issues
   `refresh-client -t <client_tty>` in the same tmux server turn.
3. **Main-owned hydration phase (`#1086`):** `NativeTerminalSessions` feeds the captured
   scrollback into the fresh native state under explicit **hydration provenance** (appending
   enough line breaks to push hydrated history above the initial viewport):
   - **Reply drain (ADR-088):** The sole reply consumer drains every parser-generated reply
     produced during hydration and **discards** it—never writing historical replies to the
     remote PTY.
   - **Effect policy (ADR-089, ADR-035):** `NativeTerminalEffectPolicy` suppresses all
     transient side effects (OSC 52 clipboard writes, BEL, OSC 9 notifications) during
     hydration regardless of transport liveness, while still seeding latest retained title
     metadata from `paneTitle` / parsed title effects.
   - **No input admission during hydration:** User input and paste remain rejected until live
     attachment admission succeeds.
4. **Live stream transition and bounded burst behavior:** Once hydration finishes its native
   feed IO fence, the buffered and live `tmux attach-session` stream is released. With
   `smcup@:rmcup@`, `tmux attach-session` emits `\x1b[H\x1b[2J` (clearing only the visible
   viewport, preserving hydrated scrollback above) and repaints the current normal or
   alternate screen, cursor, active modes, and live title, while live DA capability queries
   are answered normally under live reply dispatch. Brief concurrent lines scrolled during the
   attach handshake may overlap at the scrollback seam without corrupting the repainted
   viewport. Under extreme concurrent bursts exceeding tmux's `history-limit` (5,000 lines),
   the hydration capture cap (2,000 lines / 1 MiB UTF-8), or the 128 KiB local pre-hydration
   buffer, older excess scrollback is bounded/truncated and explicitly disclosed via
   `historyTruncated: true` without implying process exit or claiming an unbounded zero-loss
   transcript.
5. **Backpressure and remote progress:** `PtyTerminalOutput` retains its `128 KiB` per-session
   and `1 MiB` active budgets with `pause()`/`resume()` on the SSH attachment channel. Live
   qualification proved that even with an attached client's PTY master completely unread
   (stalled), tmux consumes 20,000 lines (~2 MiB) from the inner pane in ~110 ms without
   blocking the remote workload. Detached output floods likewise finish without stalling while
   `#{history_size}` remains capped at `history-limit`.

### Terminal feature matrix across persistent SSH

| Feature | Behavior across detach/reattach |
| --- | --- |
| Normal screen & scrollback | Up to 2,000 lines / 1 MiB hydrated above viewport; tmux holds up to 5,000 lines; truncation disclosed explicitly |
| Alternate screen (`vim`, TUIs) | `tmux attach-session` repaints current alternate screen on viewport; normal scrollback remains above; exiting alt screen redraws normal screen |
| Resize & multi-client | `window-size latest` tracks the latest active client; applied native geometry serial precedes PTY resize |
| Keyboard & paste | CSI-u modified keys (`extended-keys always`), bracketed paste (`\x1b[?2004h`), provider composer submit modes preserved; uncertain writes fail closed and never replay |
| Titles | Seeded from `#{pane_title}` on attach and updated live via OSC 0/2 (`set-titles on`); provider title normalization stays provider-owned |
| Links (OSC 8) | Passed through live via `:hyperlinks`; activation remains explicit host-qualified navigation |
| Clipboard (OSC 52) | Live writes honored within ADR-035/089 bounds; historical hydration writes suppressed; all OSC 52 reads refused |
| Attention (ADR-009/019/098) | Armed in-memory turn survives same-app detachment with idle timer paused while offline (no offline `Ready`, no false live `Working` claim); resumes live idle timing after reattach so a turn quieted during the outage fires `Ready` once; after restart, unavailable turn evidence starts quiet with no fabricated `Working`/`Ready`/bell |

---

## 4. Identity, incarnation markers, and uncertain effects

### Identity tuple and atomic incarnation verification

| Qualifier | Owner | Scope / stability |
| --- | --- | --- |
| `(hostId, remoteAccountTarget)` | `SshHost` | Trusted SSH host/account binding |
| `ownerLineage` | Main durable state (per user-data root & build channel) | Distinguishes independent hvir installations / acceptance channels |
| `terminalId` | `TerminalSessionRegistry` | Stable hvir terminal record ID |
| `launchOperationId` / `stopOperationId` | `TerminalSessionRegistry` | Durable per-operation idempotency key persisted before dispatch |
| `incarnation` | Generated UUID per create | Stored locally and in tmux `@hvir_incarnation` |
| `serverPid`, `serverStartTime`, `sessionId`, `paneId` | Isolated remote tmux server | Confirmed on create/reconcile; verified atomically on every attach/terminate |
| `connectionGeneration`, `ownerGeneration`, `attachmentGeneration` | `SshHost` / renderer / `PtySupervisor` | Ephemeral monotonic/UUID tokens revoking stale async completions |

In-memory tmux user options on every created session:
- `@hvir_owner_lineage`
- `@hvir_session_id`
- `@hvir_launch_op`
- `@hvir_incarnation`

**Critical cross-version format invariant (discovered in live qualification):**
In `tmux 3.5a` (and `3.4`), `#{&&:a,b}` is strictly binary and silently ignores a third
argument, whereas `tmux 3.6` evaluates variadic `#{&&:a,b,c}`. All atomic `if-shell -F`
incarnation checks **must** use a single concatenated exact equality:

```text
if-shell -t <session_id> -F '#{==:#{pid}:#{start_time}:#{session_id}:#{@hvir_incarnation},<pid>:<start_time>:<session_id>:<incarnation>}' '<effect-command>' 'display-message -p HVIR_MISMATCH'
```

Because `if-shell -F` evaluates synchronously inside tmux's single-threaded server loop without
spawning a shell, there is zero TOCTOU race between incarnation verification and `attach-session`
or `kill-session`.

### Uncertain effects, concurrency, and process-tree boundaries

- **Durable intent before dispatch:** `TerminalSessionRegistry` persists `launching` (with
  `launchOperationId` and `incarnation`) before `create()` is dispatched, and persists
  `termination-pending` (with `stopOperationId`) before `terminateExact()` is dispatched.
- **Lost launch acknowledgement:** On reconnect or restart, `#1083` reconciles a `launching`
  record by calling `queryByLaunchOp(launchOperationId)`. If found, it binds the returned
  incarnation and transitions to `live`/`detached`; only a verified reachable server reporting
  definite absence marks the launch failed—never launching a second agent on transport
  uncertainty.
- **Proof of absence vs unreachable:** Only a reachable host whose checked isolated server
  either (a) is not running (`no server running` / missing socket after verified directory
  check) or (b) responds to `queryExact` with `'absent'` or `'exited'` (`pane_dead=1`) proves
  process loss. SSH disconnect, auth failure, timeout, or `'mismatch'` leaves remote state
  `unknown` (or `termination-pending`).
- **Concurrent hvir claims and manual attachment:** Single-lineage ownership governs hvir
  access without a distributed takeover UI. Another hvir installation carries a distinct
  `ownerLineage` and cannot claim or terminate foreign sessions. Within one hvir instance,
  overlapping reconnect commands for the same exact target coalesce onto one in-flight workflow.
  Manual user attachment via `tmux -S /tmp/hvir-<uid>/tmux.sock attach` is allowed at the OS
  account level; `window-size latest` follows active resizing without granting hvir authority.
- **Loss of local records:** Because remote `@hvir_*` markers are not a second registry,
  deleting hvir's local registry does not trigger automatic adoption of orphaned remote tmux
  sessions; users retain manual inspection/cleanup commands (`#1087` docs).
- **Escaped child processes:** Explicit termination kills the exact owned tmux session and its
  controlling PTY session group. Background processes that deliberately daemonize out of the
  owned session (e.g. `setsid`/double-fork) are explicitly outside hvir's termination boundary.

---

## 5. Independent lifetimes, admission bounds, and attachment versus recovery

### Detach versus explicit termination matrix

| Trigger | Remote tmux session | Local attachment & native state | `TerminalSessionRegistry` record |
| --- | --- | --- | --- |
| SSH disconnect / sleep / network change | Untouched (keeps running) | Detached & disposed; input disabled | Retained (`unknown`) |
| Application quit / restart | Untouched (keeps running) | Detached & disposed | Retained (`unknown`) |
| Renderer reload / crash / workspace switch | Untouched (keeps running) | Detached & disposed | Retained |
| Recovery **Not now** / Escape (ADR-020) | Untouched | N/A | Protected while `launching`/`live`/`unknown`/`termination-pending`; two-skip forgetting applies only after `confirmed-exited`/`confirmed-absent` |
| Explicit terminal close (host connected) | `terminateExact` kills exact incarnation | Detached & disposed | Removed once `'terminated'` or `'already-absent'` confirmed |
| Explicit terminal close (host offline / uncertain) | Unchanged until reachable | Detached & disposed | Retained as `termination-pending`; remains visible & resolvable until settled |
| Confirmed workspace close (ADR-023) | `terminateExact` requested for workspace's owned SSH sessions | Renderer runtime, views & leases unloaded | Removed when confirmed; any offline/uncertain session retained as `termination-pending` in main with reachable resolution path |
| Missing-workspace dismissal (ADR-033) | Untouched (catalog dismissal is not process kill) | Renderer workspace & web panes revoked | Workspace dismissed from catalog; live/unknown/termination-pending SSH records retained in main and reachable via unresolved Sessions/host controls until explicitly resolved |
| Project or host removal | Requires explicit confirmation naming live/unknown/unresolved SSH sessions | Renderer/host resources disposed | Connected confirmed termination removes records; offline/unresolved records require explicit informed abandonment or remain reachable for later resolution |

### Mixed-record bounds and registry migration (`TerminalSessionRegistry`)

- **Schema migration:** Bump `TerminalSessionRegistry` format version from `6` to `7` (reading
  v1–v6 cleanly). Existing local and legacy raw-SSH records migrate with `persistence: undefined`
  (no claim of live tmux continuity; retain existing exact harness recovery).
- **Protected persistent-SSH admission cap:** Maximum **128** protected persistent-SSH records
  (`launching`, `live`, `unknown`, `termination-pending`) inside the existing **`MAX_SESSIONS = 500`**
  registry ceiling.
- **Pre-launch admission:** Before dispatching `persistentTerminals.create()`, `#1083` checks
  `protectedSshCount < 128` and writes the durable `launching` record. If full, launch fails
  visibly with an actionable capacity error without evicting any protected SSH record. If the
  pre-dispatch registry write fails, dispatch does not occur.
- **Mixed-record trimming:** During save/load trimming to `MAX_SESSIONS = 500`, protected SSH
  records are pinned and never evicted; trimming evicts only the oldest unprotected records
  (local, legacy raw-SSH, or confirmed-lost SSH). Local launch ordering, local write-failure
  behavior, and local/legacy trimming semantics remain completely unchanged.

### Attachment versus provider recovery and startup demand

- **Exact live attachment:** Reattaching to a surviving persistent SSH session validates
  current host/workspace authority and exact remote incarnation only. It does **not** rerun
  provider launch composition, probe provider resume artifacts, or require the current launch
  profile revision to match (ADR-012). An unavailable or edited profile cannot prove a
  surviving process gone or silently alter its running command/environment.
- **Confirmed loss -> provider recovery:** Only after `queryExact` proves `'exited'` or
  `'absent'` (or confirmed server loss/reboot) does the record leave the protected set and
  enter normal ADR-006/012/015/020 provider recovery (exact Resume if qualified artifact
  exists, explicit fresh launch, or unavailable refusal).
- **Startup ordering & automatic reattachment:** On application startup, main loads persisted
  SSH records as `unknown` without opening SSH connections eagerly. When a host reaches
  `connected` (via existing user/project connection paths), main reconciles persisted SSH
  records for that host through bounded control queries and automatically reattaches admitted
  visible or actively demanded sessions. Hidden sessions reconcile metadata cleanly and attach
  on demand (workspace selection or explicit Sessions Interact) without opening panes solely
  for background refresh.
- **Passive vs explicit Sessions demand:** Opening or hovering Sessions is strictly passive—zero
  host connection, authentication, materialization, or attachment demand. Explicit Sessions
  **Reconnect** or **Interact** delegates through `SessionsCommandPort` to connect/materialize
  only the single selected target and borrow its exclusive surface lease without launching a
  replacement process.

---

## 6. Surviving `hvir-agent` bridge and retained files

### Stable launch indirection and discovery pointer (ADR-099)

- At persistent SSH launch (even when Agent Access is Off or bridge preparation failed):
  - `pathPrefix`: `/tmp/hvir-<uid>/a/<lineage-short>/bin` (created/verified `0700` owned by
    remote UID; empty if access is Off or client preparation unavailable).
  - `HVIR_AGENT_DISCOVERY`: `/tmp/hvir-<uid>/a/<lineage-short>/d/<terminal-id>` (nonsecret
    targeting path, never authorization).
  - `HVIR_AGENT_WORKSPACE` / `HVIR_AGENT_SESSION`: existing nonsecret target defaults.
- When prepared for a live SSH connection generation, `RemoteAgentClientOwner` atomically
  publishes:
  1. `bin/hvir-agent` symlink -> verified cached client binary inside `RemoteClientCache`; and
  2. `0600` JSON discovery file (exclusive temp + atomic rename) containing
     `{ contract: "1.0", ownerLineage, sessionId, generation, endpoint }`.
- The Rust `hvir-agent` binary reads `HVIR_AGENT_DISCOVERY` (strict regular-file, non-symlink,
  same-UID, `0600`, `<= 4 KiB` checks) when `--instance` is omitted. Missing/stale discovery
  or dead socket returns a bounded plain-language unavailable error; interrupted post-dispatch
  requests report truthful uncertainty and are never replayed.

### Preparation demand, revocation, upgrades, and cache leases

| Event | Bridge preparation / authority behavior |
| --- | --- |
| Initial persistent SSH launch (Access On) | Admits preparation (coalesced per `(host, sshGeneration)`); failure reports plain-language unavailability without blocking terminal launch |
| Initial persistent SSH launch (Access Off) | No upload/forward; stable empty `PATH` prefix and `HVIR_AGENT_DISCOVERY` still set |
| Host reconnect / app startup with admitted surviving session demand (Access On) | Automatically prepares fresh forward and updates symlink + discovery pointer without restarting surviving process or requiring new focus gesture |
| Passive Sessions observation / host reconnect without surviving session demand | Zero preparation, upload, socket, or forwarding |
| Settings Agent Access Off -> On while surviving session attached on connected host | Automatically prepares bridge, publishes `bin/hvir-agent` symlink and discovery pointer so existing process gains access without restart |
| Access On -> Off, SSH disconnect, demand withdrawal, or app shutdown | Immediately revokes forward scope and connection-scoped grants before closing streams, unlinking socket, and invalidating discovery pointer; preserves per-session `RemoteClientCache` file leases |
| Supported package upgrade (`contract: "1.0"`) | Uploads new verified client revision, atomically updates `bin/hvir-agent`, keeps older leased revisions intact within 3-revision / 48-MiB / 16-MiB / 64-entry bounds; incompatible future major contract fails with explicit bounded error |
| Exact confirmed session termination or absence | Releases that session's `RemoteClientCache` lease via `terminal-lifecycle-contract.ts`; shared revisions stay protected until last lease releases; bounded reconciliation deletes only proven owned unleased revisions when host is reachable |
| Cache full of protected leased revisions | Refuses new bridge preparation with plain-language unavailable reason; never evicts leased revisions, enlarges bounds, or blocks SSH terminal launch |

### Persistent SSH image-paste lease (`RemoteImagePasteCoordinator`, ADR-098)

- **Storage path:** `${TMPDIR:-/tmp}/hvir-$UID/image-paste/paste.<random>/image.png` (falling
  back to `/tmp` when `TMPDIR` is unsafe/relative; avoids `$XDG_RUNTIME_DIR` on persistent SSH
  so staged PNGs survive Linux `Linger=no` last-SSH-connection teardown).
- **Split lifetimes:** In-flight clipboard read, staging, and path insertion stay bound to the
  active renderer owner/generation and live SSH attachment generation (late completion fails
  closed without writing to a replacement attachment). Once path insertion succeeds, the file
  lease binds to the exact persistent SSH session incarnation via
  `terminal-lifecycle-contract.ts`, surviving disconnect, renderer revocation, and app quit.
- **Cross-restart bounds and reconciliation:** Preserves ADR-026's 24-hour TTL and per-host
  **16-image / 64-MiB** cap across restarts. On first paste or reconciliation per host,
  `RemoteImagePasteStorage` inspects immediate `paste.*` entries, removes entries older than
  24 hours, and counts surviving `<24h` entries toward the 16-image / 64-MiB limit without
  resetting age or capacity. Explicit termination, confirmed process loss, workspace removal,
  or host removal schedules bounded deletion when reachable, retaining ADR-026's documented
  eventual-cleanup limitation when a host stays offline.

---

## 7. Worked lifecycle proofs

1. **Lost launch acknowledgement cannot authorize a second agent:**
   - Main reserves persistent-SSH slot (`protectedSshCount < 128`) and persists `{ id, status: 'launching', launchOperationId: 'op-1', incarnation: 'inc-1' }` in `TerminalSessionRegistry` *before* calling `persistentTerminals.create()`.
   - Remote tmux creates the session tagged with `@hvir_launch_op=op-1` and `@hvir_incarnation=inc-1`, then Wi-Fi drops before the SSH response reaches hvir.
   - Local record stays `launching` (protected). On reconnect or restart, `#1083` calls `queryByLaunchOp('op-1')`, finds the exact session, binds `{ serverPid, serverStartTime, sessionId, paneId }`, transitions to `live`/`detached`, and attaches—never dispatching a second `create()`.
2. **Server replacement or ID reuse cannot redirect attach or termination:**
   - Original session recorded `{ serverPid: 1001, serverStartTime: 1700000000, sessionId: '$0', incarnation: 'inc-1' }`.
   - Remote host kills/restarts tmux server on the same `/tmp/hvir-<uid>/tmux.sock` and creates a new session `$0` (`serverPid: 2002`, different `start_time` and `@hvir_incarnation`).
   - Subsequent `attach()` or `terminateExact()` executes `if-shell -t $0 -F '#{==:#{pid}:#{start_time}:#{session_id}:#{@hvir_incarnation},1001:1700000000:$0:inc-1}' ...`. Tmux evaluates false atomically and emits `HVIR_MISMATCH`. hvir fails closed without attaching to or killing the replacement session.
3. **Stale attachment completion cannot regain authority:**
   - Attachment generation `G1` is cancelled when SSH drops or renderer switches; main increments to `G2` and revokes `G1`'s listeners, input authority, and `NativeTerminalSessions` handle.
   - Late data chunks, parser effects, or `attach()` resolution from `G1` check `attachmentGeneration === current` -> rejected immediately, closing only `G1`'s channel without feeding `G2`'s native state, firing OSC 52/bell effects, or detaching `G2`.
4. **Offline close cannot erase unresolved identity:**
   - User closes a persistent SSH terminal while SSH is offline. Main persists `status: 'termination-pending'` with `stopOperationId` and detaches local views, keeping the record in the protected set and visible in unresolved UI/Sessions.
   - Even across app restart, workspace close (ADR-023), or missing-workspace dismissal (ADR-033), the record stays retained until reconnect runs `terminateExact()` and confirms `'terminated'` or `'already-absent'`.
5. **Full persistent-SSH admission refuses new launch without evicting protected records:**
   - Registry holds 128 protected persistent-SSH records plus 372 local records (`500` total).
   - A 129th persistent SSH launch checks `protectedSshCount < 128` -> fails closed with an actionable capacity refusal before dispatch; all 128 protected records remain intact.
   - A new local launch adds record 501; trimming evicts only the oldest *local* record, leaving all 128 protected SSH records untouched and preserving local ordering and trimming semantics.
6. **Preserved local behavior:**
   - `LocalHost.persistentTerminals` is `undefined`. Local terminal launch, input, resize, exit, close, app shutdown, attention, image paste fallback, and exact provider recovery execute the direct-PTY path with zero tmux probes, executable invocations, or sockets—even when `tmux` is installed on the local machine.
7. **Positive attention outcome for a turn becoming quiet during an outage:**
   - User submits a prompt in a persistent SSH terminal (`Working` armed in memory). Wi-Fi drops 2 seconds later while the remote agent continues running.
   - While disconnected, UI shows disconnected/unknown state; idle timer is paused so local silence does not fire false `Ready`.
   - Remote agent finishes its turn during the outage. Wi-Fi returns within the same app lifetime; hvir reattaches, hydrates bounded scrollback with hydration provenance (no bells/OSC 52/Ready manufactured from hydration), enters live output, observes live quiet for the configured idle threshold, and raises `Ready` once.
   - If instead hvir quit and restarted before reconnecting, in-memory turn evidence is unavailable; reattachment starts quiet and never fabricates `Working` or `Ready` from hydration.

---

## 8. Required child handoffs and delegated nonblocking details

### Gate handoff to `#1082`–`#1087`

| Consumer | Accepted contract handoff |
| --- | --- |
| `#1082` — SSH backend | Minimum `tmux >= 3.4`; explicit discovery (`PATH`, `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`); probed `default-terminal` (`tmux-256color`, fallback `xterm-256color`, fail closed if neither); `/tmp/hvir-<uid>/tmux.sock` (`0700` verified dir); `ProjectHost.persistentTerminals?: PersistentTerminalPort` (`undefined` on `LocalHost`); private SSH collaborator; `if-shell -t <id> -F` single-concat exact incarnation check; attach-first (`<= 128 KiB` pre-hydration buffer) + atomic `capture-pane -p -e -J -S -2000 -E -1 \; refresh-client` (`<= 1 MiB`, `10 s` timeout, explicit `historyTruncated`); server options including `smcup@:rmcup@`, `window-size latest`, `extended-keys always` (`csi-u`), `remain-on-exit on`; `SPAWN_PTY_BAN` extension to `persistentTerminals` |
| `#1083` — Lifecycle & registry | Registry v7 schema; `128` protected SSH cap inside `MAX_SESSIONS = 500`; durable `launching` and `termination-pending` before dispatch; lost-ack reconciliation via `@hvir_launch_op`; detach-vs-terminate across app exit, renderer loss, ADR-020/023/033, and project/host removal; profile-independent live attach vs confirmed-loss provider recovery; `terminal-lifecycle-contract.ts` + `terminal-lifecycle-publication.ts`; `AgentApplicationRuntime` leaf-port wiring conversion and ESLint direction rule |
| `#1084` — Terminal & Sessions UI | Distinct states (`attached`, `attaching`, `detached`/`unknown`, `confirmed-exited`/`confirmed-absent`, `termination-pending`); no distributed conflict takeover UI (`window-size latest` + single-lineage); coalesced reconnect commands; passive Sessions zero-demand rule; explicit `SessionsCommandPort` reconnect, single-target materialization/Interact, and unresolved termination resolution; opaque handles only (no raw tmux targets, socket paths, or incarnation strings in renderer/DOM/logs) |
| `#1085` — `hvir-agent` bridge | ADR-099 stable lineage-scoped `PATH` prefix + `HVIR_AGENT_DISCOVERY` pointer; Rust client bounded discovery-file resolution; explicit preparation demand matrix (including reconnect/startup and Off->On without process restart, excluding passive observation); per-session `RemoteClientCache` leases within 3-revision / 48-MiB / 16-MiB / 64-entry bounds; lifecycle-contract subscription & reverse-direction ESLint enforcement |
| `#1086` — Terminal fidelity & image leases | ADR-098 fresh `libghostty` state per SSH attachment generation; main-owned hydration provenance on `NativeTerminalSessions`, sole reply drain (discard during hydration), and `NativeTerminalEffectPolicy` (suppress OSC 52/BEL/OSC 9 during hydration, keep title); `PtyTerminalOutput` backpressure compatibility; ADR-019/098 paused-detached attention outcome; ADR-026/098 `RemoteImagePasteCoordinator` post-insertion session lease, cross-restart 16-image / 64-MiB / 24h accounting, and lifecycle-contract subscription |
| `#1087` — Real-host acceptance & docs | Supported 4-row OS/launch matrix below, explicit opted-in capability gates, finite deadlines, negative prerequisite refusal, local tmux-present isolation proof, user-facing `docs/ssh-sessions.md` (linked from `README.md`), `CONTRIBUTING.md`, and `docs/macos-ssh-acceptance.md` updates |

### Explicitly delegated nonblocking implementation details

These details cannot alter accepted authority, lifetimes, dependency directions, or bounds:

| Detail | Owning child |
| --- | --- |
| Private collaborator module names under `src/main/project-host/` and exact wire formatting of tmux helper commands | `#1082` |
| Exact JSON field names inside registry v7 and internal state-machine helper split under `src/main/terminal/` | `#1083` |
| Exact badge/button copy, icon styling, and `SessionsCommandPort` payload field names within existing opaque-handle exclusions | `#1084` |
| Atomic temp-file naming and symlink-swap mechanics for `bin/hvir-agent` and `HVIR_AGENT_DISCOVERY`, and exact Rust error strings | `#1085` |
| Exact hydration newline padding calculation, `PtyStreamAttachment` provenance field names, and `RemoteImagePasteStorage` lease metadata file format | `#1086` |
| Exact acceptance environment variable names for opted-in capabilities and artifact JSON formatting | `#1087` |

Any newly discovered durable conflict returns to `#1081` before affected implementation proceeds.

---

## 9. `#1087` required real-host closure matrix

### Platform rows and launch paths

| Row | Application host | SSH host | Launch path | Required scope |
| --- | --- | --- | --- | --- |
| **L-L** | Linux (`x86_64` or `arm64`, graphical) | Linux (`tmux >= 3.4`) | Candidate `npm run build` then `npm run preview` in disposable graphical account with bundled clients | Full scenario suite (continuous execution, outage/sleep/quit/abrupt kill, interrupted ops, truthful loss/reboot/server-kill, fidelity, bridge reconnect/upgrade, prerequisites, local isolation) |
| **L-M** | Linux (graphical) | macOS (`tmux >= 3.4`) | Same Linux application path against separately configured macOS SSH target | Focused macOS-SSH-host scenarios: non-interactive Homebrew tmux discovery, short `sun_path` socket, last-SSH survival, fidelity/resize/extended-keys, bridge reconnect, prerequisite refusal |
| **M-L** | macOS (`arm64`) | Linux (`tmux >= 3.4`) | For LAN targets: `npm run acceptance:ssh:macos` (ADR-029 Developer ID signed `dev.hvir.ssh-acceptance` channel + coexistence checks). For non-LAN targets: candidate build/preview or the same signed bundle | Full macOS-app + Linux-SSH suite including ADR-029 LAN coexistence, sleep/resume, network change, quit/restart, abrupt kill, fidelity, image lease, bridge reconnect/upgrade, Linux `KillUserProcesses`/linger behavior, local isolation |
| **M-M** | macOS (`arm64`) | macOS (`tmux >= 3.4`) | Same macOS launch rules against separately configured macOS SSH target (ADR-029 signed channel required for LAN) | Focused macOS-app + macOS-SSH proof: continuous execution through sleep/quit/restart, non-interactive Homebrew discovery, short socket, fidelity, bridge reconnect |

### Justified evidence sharing (no platform dropped)

- Both application OSes (**Linux** and **macOS**) and both SSH-host OSes (**Linux** and **macOS**)
  receive direct end-to-end evidence.
- Pure seam proofs owned by `#1082`–`#1086` (registry crash/write-failure ordering, mixed-record
  128/500 capacity, cache cap exhaustion, image-paste 16/64-MiB/24h expiry matrix, ESLint
  direction fixtures) are cited once from their owning seams rather than multiplied across all
  four OS combinations.
- Destructive host-reboot and account-wide logout exercises run on an explicitly disposable
  opted-in Linux VM/host (covering **L-L** / **M-L**) and tmux-server replacement runs on both
  Linux and macOS SSH targets; macOS host reboot is optional only if a disposable macOS VM is
  unavailable, provided tmux-server replacement and truthful-loss reconciliation are directly
  proved on macOS SSH.
- ADR-029 signed coexistence evidence covers macOS LAN rows (**M-L** LAN / **M-M** LAN) and
  never substitutes for Linux or non-LAN rows; raw Electron or unsigned/ad-hoc bundles never
  substitute for macOS LAN rows.

### Opted-in capabilities, safety, and finite deadlines

- Preserve existing `acceptance:ssh:real-host` monthly/manual defaults: one protected
  `HVIR_REAL_SSH_*` target, 20-minute enclosing job deadline, exit status `2` (`unavailable`)
  when all target config is absent, exit failure on partial/invalid config.
- Configuring `HVIR_REAL_SSH_*` alone does **not** opt into persistence, controlled outage,
  logout-policy, or destructive reboot/server-kill exercises. Each requires an explicit
  capability opt-in flag targeting a pinned disposable host/account.
- Every phase (setup, outage exceeding SSH keepalive/teardown, reconnect/reconcile, fidelity,
  cleanup) carries an explicit finite deadline fitting within the 20-minute automated job;
  manual sleep/reboot exercises use a separately bounded explicit invocation.
- Missing required tmux on an opted-in target produces an actionable prerequisite refusal
  (satisfying only the negative prerequisite test, never a passing persistence row). An
  unavailable required row, missing signing input, or opted-out required scenario leaves
  `#1087` acceptance unmet.

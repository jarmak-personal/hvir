# ADR-097: SSH-only persistent terminals via isolated remote tmux

> Lifecycle: Active
> Supersedes: [ADR-006](ADR-006-exact-harness-recovery.md) | partial | SSH terminal continuity, attachment-versus-termination cleanup, exact live attachment before provider recovery, and minimal in-memory remote tmux ownership/incarnation markers; local direct PTYs, no PTY daemon, no tmux control mode, no second remote registry, and exact harness recovery after confirmed loss remain unchanged.
> Supersedes: [ADR-010](ADR-010-project-host-remote-boundary.md) | partial | Approved installed remote tmux >= 3.4 prerequisite, optional SSH-only persistentTerminals port on ProjectHost, and SSH transport detachment semantics; host-qualified paths, LocalHost direct PTYs, role-aware transport pooling, and no remote hvir server or daemon remain unchanged.
> Supersedes: [ADR-012](ADR-012-harness-providers-launch-profiles.md) | partial | Matching-launch-revision requirement only for exact live attachment to a surviving persistent SSH process; fresh launches, confirmed-loss provider resume, host/trust checks, and provider-owned composition remain unchanged.
> Supersedes: [ADR-020](ADR-020-two-explicit-recovery-skips-forget-record.md) | partial | Recovery-skip forgetting only for persistent SSH records whose remote process is live, unknown, or pending termination; two-skip forgetting still applies after confirmed remote process loss and to all local records.
> Supersedes: [ADR-023](ADR-023-closed-workspace-lifecycle.md) | partial | Confirmed workspace close immediately forgetting every terminal record only for persistent SSH sessions with unresolved offline termination; renderer/view teardown still runs while main retains the unresolved record until confirmed terminated or absent.
> Supersedes: [ADR-024](ADR-024-demand-driven-terminal-workspace-lifecycle.md) | partial | Persistent SSH session-versus-attachment lifecycle vocabulary, demand-driven automatic exact reattachment on host return, and explicit single-target materialization from Sessions without launching a fresh process; local demand-driven lifecycle and passive observation rules remain unchanged.
> Supersedes: [ADR-033](ADR-033-successful-discovery-dismisses-missing-workspaces.md) | partial | Missing-workspace dismissal immediately forgetting every terminal record only for live, unknown, or unresolved-termination persistent SSH sessions; Git discovery remains authoritative for catalog presence while unresolved SSH session identity stays reachable until settled.

## Context

SSH sessions in hvir previously bound remote process survival to a single SSH PTY channel.
Network roaming, laptop sleep, SSH transport teardown, renderer reloads, and application restarts
terminated running remote harnesses, child tools, and ordinary shells. Exact provider resume
recovers conversations after process loss, but it cannot keep an active remote turn or shell
process running across disconnection.

Preserving SSH work without introducing a custom remote hvir daemon requires an unprivileged,
installed remote session owner and explicit separation between remote process identity,
durable local intent, transport availability, and attachment lifetime. Local terminals do not
share SSH transport fragility and must retain their direct PTY path with zero tmux dependency.

## Decision

### SSH-only tmux prerequisite and host isolation

New SSH terminals—both harness sessions and ordinary shells—run inside an isolated remote
`tmux` server on supported Linux and macOS SSH hosts. The minimum supported version is
`tmux >= 3.4`, providing `allow-passthrough`, `extended-keys`, `extended-keys-format`,
`focus-events`, `set-titles`, `window-size latest`, and `remain-on-exit`. Older versions
(including stock Ubuntu 22.04's `3.2a`) are unsupported.

The SSH adapter discovers `tmux` explicitly by checking the remote `PATH` followed by
`/opt/homebrew/bin/tmux`, `/usr/local/bin/tmux`, and `/usr/bin/tmux`, because non-interactive
macOS SSH omits Homebrew paths. Missing, unsupported, or unusable `tmux` fails persistent SSH
launch with an actionable error; persistent launch never silently falls back to a raw SSH PTY.
hvir never installs `tmux`, modifies host privileges, or changes host logout policy.

All hvir-owned sessions on a remote account share one isolated server launched with
`tmux -f /dev/null -S <socket>`, using a short private path `/tmp/hvir-<uid>/tmux.sock` inside
a verified user-owned, non-symlink `0700` directory. This path stays well below macOS's
104-byte `sun_path` limit (unlike `$TMPDIR`) and avoids Linux `systemd-logind` removal of
`$XDG_RUNTIME_DIR` when `Linger=no` and the last SSH connection closes. Personal tmux servers,
configuration files, and hooks are never inspected, modified, or adopted. On Linux hosts with
`KillUserProcesses=yes`, user-owned `loginctl enable-linger` is an explicit host prerequisite;
host reboot, tmux server failure, and host `/tmp` cleanup policy (such as `systemd-tmpfiles`
age rules) remain truthful process-loss boundaries, never survival claims.

`LocalHost` exposes no persistence capability, performs zero tmux probes or executable
invocations, creates no sockets, and keeps direct local PTYs and exact harness recovery
unchanged.

### Persistence seam and lifecycle publication

`ProjectHost` exposes one narrow optional SSH-only capability port:
`readonly persistentTerminals?: PersistentTerminalPort`, matching the optional `streamLocal`
pattern. `LocalHost` leaves it `undefined`; `SshHost` implements it by delegating tmux
discovery, command composition, exact targeting, capture, and attachment transport to a private
SSH collaborator while preserving host identity, authentication, connection state, capability
caching, and role-aware transport pooling (control channels for bounded tmux queries/commands,
terminal channels for long-lived attachments).

The main-owned PTY supervisor remains the sole application entry point for terminal creation
and lifecycle control; lint enforcement extends the existing `spawnPty` restriction to forbid
non-supervisor application access to `persistentTerminals`. No concrete `SshHost` downcasts or
parallel backend frameworks are permitted.

Main terminal coordination owns a narrow leaf contract
(`src/main/terminal/terminal-lifecycle-contract.ts`) and projection publisher
(`src/main/terminal/terminal-lifecycle-publication.ts`). Subscribers (`RemoteAgentClientOwner`,
`RemoteImagePasteCoordinator`) receive host-qualified terminal identity, remote incarnation,
relevant connection/attachment generations, and authoritative lifecycle transitions through
composition wiring, without importing concrete supervisor, registry, publisher, or `SshHost`
implementations or types. The contract carries no grants, credentials, raw tmux handles, or
session mutation authority.

### Exact identity, incarnation markers, and uncertain effects

Every persistent SSH session is qualified by:

- trusted `(hostId, remoteAccountTarget)` host binding;
- durable hvir application ownership lineage (`ownerLineage`, distinct per user-data root and
  build channel);
- durable local terminal ID and launch/stop operation IDs;
- tmux server incarnation (`#{pid}`, `#{start_time}`) and session/pane identity
  (`#{session_id}`, `#{pane_id}`);
- minimal in-memory tmux session user options (`@hvir_owner_lineage`, `@hvir_session_id`,
  `@hvir_launch_op`, `@hvir_incarnation`); and
- independent host connection, renderer owner, and attachment generations.

These in-memory tmux user options are strictly operational targeting markers; they do not
authorize a second durable remote registry, remote file store, or automatic adoption of
unrelated or locally forgotten sessions. Reused aliases, sockets, session names, tmux IDs, or
PIDs alone never establish identity.

Per-session launch environment, `unsetEnv`, `cwd`, and provider-composed `argv` are passed
explicitly to the remote session without mutating the shared tmux server environment so
sessions cannot leak state to one another. Durable local intent is persisted in
`TerminalSessionRegistry` before irreversible remote create or terminate dispatch. If a create
acknowledgement is lost, reconciliation queries `@hvir_launch_op` on the isolated server to
bind the already-created session rather than launching a duplicate agent.

Exact attachment and explicit termination validate server and session incarnation atomically
inside the single-threaded tmux server using `if-shell -t <session_id> -F` with a single
concatenated exact equality over `#{pid}`, `#{start_time}`, `#{session_id}`, and
`#{@hvir_incarnation}` (avoiding multi-argument `#{&&:...}` arity differences across tmux 3.4,
3.5a, and 3.6). Server replacement, socket substitution, or ID reuse fails closed.

Concurrent attachment uses simple deterministic policy: `window-size latest` follows the most
recent client without shrinking to the smallest client, and single-lineage ownership governs
hvir claims without a distributed takeover UI. A second hvir instance with a different lineage
cannot claim another instance's owned sessions. Manual user attachment to an hvir socket is
permitted as an account-level escape hatch without transferring hvir authority. Explicit
termination targets the exact tmux session; child processes that deliberately escape the
owned PTY/session (for example via `setsid`/double-fork) are outside hvir's termination
guarantee.

### Independent lifetimes, admission bounds, and attachment versus recovery

For persistent SSH sessions, transport availability, renderer attachment, remote process
existence (`launching`, `live`, `unknown`, `confirmed-exited`, `confirmed-absent`,
`termination-pending`), and explicit termination intent are distinct facts:

- **Detach without termination:** SSH transport loss, laptop sleep, renderer loss/rollover,
  workspace navigation, and application exit dispose only the current attachment, releasing
  local subscriptions, timers, and channels while remote work continues with no client-imposed
  expiry.
- **Explicit termination:** Closing a persistent SSH terminal records durable
  `termination-pending` intent and targets the exact remote incarnation. While offline or
  uncertain, the record remains retained and reachable until exact reconciliation confirms
  termination or absence.
- **Container cleanup and recovery skips:** Recovery skips (ADR-020) never forget a persistent
  SSH record whose remote state is live, unknown, or termination-pending. Confirmed workspace
  close (ADR-023) unloads renderer runtime and views while requesting termination and retaining
  unresolved-termination SSH records until settled. Successful Git discovery (ADR-033) still
  dismisses missing workspaces from the catalog while unresolved persistent SSH records remain
  reachable through main's unresolved-session surface (including Sessions). Project or host
  removal refuses to silently drop live, unknown, or unresolved-termination records without
  preserving an explicit resolution or informed-abandonment path.
- **Mixed-record bounds and admission:** `TerminalSessionRegistry` keeps its 500-record bound
  and reserves a finite ceiling of 128 protected persistent-SSH records (`launching`, `live`,
  `unknown`, `termination-pending`). Persistent SSH launch reserves capacity before dispatch
  and refuses new launches visibly when full. Save/load trimming never evicts protected SSH
  records while preserving local launch ordering, write-failure behavior, and existing
  local/legacy trimming semantics.
- **Attachment versus recovery:** Legacy raw-SSH and pre-persistence registry records migrate
  without claiming live tmux continuity. Reattachment resolves the exact surviving remote
  incarnation directly without re-running provider launch composition, probing resume
  artifacts, or requiring the current launch profile revision to match (ADR-012); host and
  workspace authority still apply. Only confirmed remote process loss admits exact provider
  resume or explicit fresh launch. When a host connection returns, hvir automatically
  reattaches admitted visible or demanded sessions under the presentation-demand rules; passive
  Sessions observation creates no host connection or authentication demand, while explicit
  Sessions Interact may materialize one selected retained SSH target without launching a new
  process.

Detailed contract tables, worked lifecycle proofs, child handoffs, and the real-host closure
matrix live in [the SSH persistent terminal contract](../ssh-persistent-terminals.md).

## Consequences

Remote agents and shells survive Wi-Fi changes, sleep, SSH loss, and hvir quit/restart without
introducing a resident hvir daemon or changing local terminal behavior. Lost acknowledgements,
offline closes, and server replacements reconcile fail-closed without duplicate launches or
wrong-target termination.

Supporting remote persistence introduces a `tmux >= 3.4` prerequisite on SSH hosts, explicit
user-owned host policy considerations (`KillUserProcesses`, `/tmp` age cleanup), and additional
lifecycle states in `TerminalSessionRegistry`, `PtySupervisor`, and terminal/Sessions views.
Namespace isolation under `/tmp/hvir-<uid>` separates hvir from personal tmux sessions, but
does not isolate processes from other programs running under the same remote OS account.

## Rejected alternatives

- **A custom remote hvir daemon:** Violates ADR-010's daemon-free boundary and creates a
  resident installation, upgrade, and security-surface obligation on remote hosts.
- **Mosh as the persistence owner:** Addresses roaming while its client survives, but source
  and upstream assessment show no ordinary-client reattach after the original client exits,
  leaving hvir quit/restart unsolved without tmux or a custom session owner.
- **tmux control mode (`-CC`):** Couples hvir to tmux's separate command/notification protocol
  and duplicates terminal rendering ownership already handled cleanly by ordinary attachment
  into `libghostty` (see [ADR-098](ADR-098-persistent-ssh-native-terminal-hydration-and-effects.md)).
- **Storing sockets in `$XDG_RUNTIME_DIR` or `$TMPDIR`:** On headless Linux with `Linger=no`,
  `$XDG_RUNTIME_DIR` is removed when the last SSH session ends; on macOS, `$TMPDIR` paths
  commonly exceed 49 bytes and overflow the 104-byte `sun_path` limit.
- **Silent fallback to raw SSH PTY when tmux is missing:** Violates user expectations of
  persistence silently instead of failing with an actionable prerequisite error.
- **Applying tmux to local terminals:** Adds an unnecessary local dependency and complexity
  without solving a local reliability problem.

# ADR-099: Surviving SSH hvir-agent bridge discovery, preparation demand, and client leases

> Lifecycle: Active
> Supersedes: [ADR-055](ADR-055-connection-scoped-remote-agent-client.md) | partial | Connection-scoped immutable launch endpoint metadata, launch-only bridge preparation trigger, and forward-only client file leases only for surviving persistent SSH terminals; connection-scoped socket admission and grants, remote-account trust, transport-only Rust client, cache bounds, no daemon, and no request replay remain unchanged.

## Context

[ADR-055](ADR-055-connection-scoped-remote-agent-client.md) binds the remote `hvir-agent`
socket pathname, bundled client path, and cache lease to the SSH connection generation active
at terminal launch. Under [ADR-097](ADR-097-ssh-persistent-terminals-via-tmux.md), an SSH
agent process outlives its original SSH connection, hvir application lifetime, Agent Access
toggles, and hvir package upgrades while its POSIX process environment remains immutable.

Without a stable launch-time indirection and session-scoped client file leases, a surviving
remote process would stay pinned to an expired socket or retired client binary after reconnect,
restart, upgrade, or enabling Agent Access from Off to On. At the same time, passive
observation or host reconnection alone must not expose a bridge or resurrect expired
connection-scoped grants.

## Decision

### Stable launch indirection and single-lineage discovery

Persistent SSH terminals receive a stable, transport-owned, nonsecret environment at launch
regardless of whether Agent Access is currently On, Off, or temporarily unavailable:

- A stable private `PATH` prefix under the checked `0700` remote hvir namespace, scoped to
  hvir's durable application `ownerLineage` (`/tmp/hvir-<uid>/a/<lineage-short>/bin`). When
  Agent Access is Off or preparation fails at launch, that directory exists and remains empty
  so launch succeeds cleanly without failing the terminal.
- A stable protected environment variable (`HVIR_AGENT_DISCOVERY`) pointing to a
  session-scoped private file path under the same lineage namespace
  (`/tmp/hvir-<uid>/a/<lineage-short>/d/<session-id>`), alongside existing nonsecret workspace
  and session target defaults.

When bridge access is prepared for a current SSH connection generation, `RemoteAgentClientOwner`
atomically publishes:

1. the `bin/hvir-agent` symlink pointing to the verified cached Rust client binary in
   `RemoteClientCache`; and
2. the `0600` session-scoped discovery pointer file (via exclusive temp write plus atomic
   rename) recording the exact contract version, `ownerLineage`, `sessionId`, current forward
   `generation`, and active forwarded Unix socket pathname.

The transport-only Rust `hvir-agent` client resolves its target socket by reading
`HVIR_AGENT_DISCOVERY` (failing closed if the file is missing, unreadable, a symlink, wrong
owner/mode, oversized, or malformed) unless overridden by an explicit `--instance` argument.
Environment values and discovery files are strictly targeting data, never proof of
authorization: main still validates trusted SSH transport provenance, current forward
generation, standing Agent Access state, and per-generation grants on every request. Because
discovery paths and records are scoped to `ownerLineage`, a second hvir instance cannot
accidentally intercept or serve another instance's surviving process.

### Preparation demand, revocation, and upgrade compatibility

Bridge preparation (client upload/verification, forwarded Unix socket creation, and discovery
pointer publication) requires both standing Agent Access enabled AND explicit active demand on
that logical host:

- **Admitted demand triggers:** Initial persistent SSH terminal launch; automatic or explicit
  reattachment of an owned surviving session on host reconnect or application startup;
  explicit presentation demand for an attached surviving session; and an Off-to-On Agent Access
  transition while at least one owned surviving session is attached on that connected host.
  Existing accepted surviving-session demand authorizes automatic bridge preparation on
  reconnect without requiring a new terminal launch or focus gesture.
- **Excluded non-triggers:** Passive Sessions observation, project discovery, or an SSH host
  reconnecting with no admitted surviving-session demand creates zero upload, socket, or
  forwarding work.
- **Coalescing and withdrawal:** Concurrent demand on the same `(host, sshGeneration)` shares
  one bounded preparation. Demand withdrawal, cancellation, Off, host disconnect, or
  application exit aborts in-flight preparation, revokes forward scope and grants before
  releasing streams and unlinking the socket, and clears or invalidates active discovery
  pointers so late completions cannot publish stale endpoints.

The Rust client remains transport-only under [ADR-069](ADR-069-rust-client-source-policy.md).
Across supported hvir upgrades within the `1.0` framing contract, `RemoteAgentClientOwner`
uploads the new client revision, atomically updates `bin/hvir-agent`, and retains older
in-use revisions via per-session leases so already-resolved binaries remain runnable. If a
future major contract mismatch renders an older binary incompatible, main returns a bounded,
plain-language incompatibility error (or rejects incompatible framing explicitly) without
selecting another instance, replaying requests, or disrupting the remote terminal. Interrupted
requests after dispatch preserve truthful uncertainty and are never replayed.

### Per-session client file leases and bounded retention

Client file retention is separated from active bridge authority. `RemoteClientCache` retains
[ADR-055](ADR-055-connection-scoped-remote-agent-client.md)'s existing hard bounds (3
revisions, 48 MiB total, 16 MiB per client, 64 immediate directory entries), adding
session-scoped client leases driven solely by
`src/main/terminal/terminal-lifecycle-contract.ts`:

- Preparing or rebinding a bridge for a persistent SSH session records a client lease bound to
  that session's exact remote incarnation.
- Disconnect, Off, application shutdown, unknown remote state, and unresolved termination
  revoke active bridge authority immediately while preserving the session's client file lease.
- Exact confirmed session termination or confirmed absence releases that session's lease; a
  shared client revision stays protected until every lease referencing it is released.
- Once unleased and reachable, bounded reconciliation removes only proven owned obsolete
  revisions. When protected leased revisions fill the 3-revision / 48-MiB / 64-entry bounds,
  additional bridge preparation refuses with a plain-language unavailable explanation without
  evicting leased revisions, enlarging limits, or blocking SSH terminal launch.

Detailed demand tables, atomic publication invariants, and child handoffs live in
[the SSH persistent terminal contract](../ssh-persistent-terminals.md).

## Consequences

Surviving remote agents keep working through SSH disconnects, hvir restarts, Off-to-On toggles,
and supported package upgrades without restarting the process or mutating its environment.
Revoked grants, expired connection generations, and competing hvir instances remain unable to
regain or hijack authority, and remote client storage stays strictly bounded.

Reserving per-session leases across multiple package upgrades can fill the 3-revision cache cap
if long-lived sessions span three distinct client binaries simultaneously; new bridge
preparations then report bounded unavailability until older sessions end and release their
leases, while ordinary SSH terminals remain unaffected. Adding discovery-file resolution to the
Rust client introduces one small, bounded read-only path check while keeping all command
semantics in main.

## Rejected alternatives

- **Keeping a fixed socket path across connections:** Collapses distinct SSH connection
  generations onto one pathname, weakens generation-pinned cleanup/inode verification, and
  risks routing requests across stale or competing instances.
- **Spawning a remote proxy or multiplexer daemon:** Violates ADR-010 and ADR-055's prohibition
  on resident remote services.
- **Preparing bridges eagerly on every SSH reconnect regardless of session demand:** Exposes
  forwarded sockets without user or surviving-session demand and wastes SSH control/SFTP
  capacity.
- **Deleting cached clients on disconnect or shutdown:** Leaves surviving remote processes with
  broken binaries if they invoke an already-resolved client path after reconnect or restart.
- **Enlarging cache bounds or silently evicting leased revisions under pressure:** Breaks
  bounded remote storage or breaks live surviving sessions unpredictably.

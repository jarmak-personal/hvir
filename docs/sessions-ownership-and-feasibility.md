# Sessions ownership and topology feasibility

This document is the ownership and feasibility gate for the global Sessions work. It
defines how later Sessions children compose existing facts without becoming a second
session authority, terminal runtime, provider observer, or activity classifier. It does
not implement projection, IPC, UI, usage sampling, terminal attachment, or topology.

The decisions below apply ADR-003, ADR-006, ADR-008 through ADR-010, ADR-012,
ADR-014, ADR-019, ADR-024, ADR-031, and ADR-034. They do not establish a new
project-wide rule, so this evaluation adds no ADR.

Later implementation follows ADR-014's existing test-altitude rule. This gate does
not restate a child-by-child verification plan.

## Decision summary

The Session details popover has been removed from terminal rows and Sessions cards.
Context meters and compaction indicators remain inline; context-menu gestures no longer
request cumulative usage. Shared provider telemetry and contributor token accounting
retain their existing owners. The dedicated Sessions usage IPC, demand controller,
observation port, and PTY usage-target resolver have also been removed; Sessions has no
cumulative-usage consumer.

`SessionsProjectionCoordinator` is the one named projection coordinator. It lives in
the existing Electron renderer process and is constructed by the Sessions feature, not
by `App` as a global state owner. The renderer is the only process that already owns the
current attention and terminal-presentation facts. Assembling there avoids copying those
authorities into main. Heavy provider, artifact, and host work remains in main behind
narrow typed ports.

The coordinator owns only an immutable derived snapshot and its consumer lifetime. It
does not own any project, workspace, retained session, PTY, connection, telemetry,
usage counter, attention, activity, runtime, surface, input, resize, or lifecycle-command
state. Opening Sessions acquires one observation-demand lease; hiding or leaving Sessions
releases it and disposes the coordinator's subscriptions and requests. Reopening
reconstructs a current snapshot from the retained owners, so a quiet night does not turn the view into an empty state.

Main exposes a renderer-generation-qualified `SessionsObservationPort` as an adapter over
the existing owners. That port is not a store or a coordinator. It registers change
observation before taking the initial snapshot, returns one monotonic revision, and emits
later revisions only to the exact current demand lease. A revision gap, renderer rollover,
or reconnect requires a fresh snapshot. A stale lease, generation, request, or asynchronous
result is discarded.

The projection joins facts with bounded, opaque hvir-owned handles. Project and workspace
IDs may provide presentation identity. An internal terminal handle may resolve to the exact
retained terminal and an internal PTY handle may additionally resolve to one live PTY
instance and renderer generation. Sessions adds no mapping for provider session or
conversation identifiers, artifact locations, raw host paths, or PTY authority; each stays
inside its existing owner. Those values do not enter Sessions IPC, persistence,
diagnostics, DOM attributes, or logs.

Codex App Server and Claude Code hooks are both **unsupported for topology in this pass**.
Neither satisfies the exact native-terminal, content-free, demand-scoped local and SSH
boundary. Consequently the topology child must be deferred rather than inventing a
contract. The global projection, overview, and live terminal detail remain independent
of provider topology.

## Owner and reuse inventory

| Fact or resource | Current authority | Reusable seam | Sessions rule |
| --- | --- | --- | --- |
| Registered projects and discovered workspaces | Main `ProjectRegistry` | `ProjectRegistry.state()`, `projectById()`, and the existing `project:state` publication | Reuse the loaded catalog and its display IDs. Do not discover, open, refresh, materialize, or connect anything for Sessions. |
| Host connection | One logical `ProjectHost` through `ProjectHostCatalog`; `ProjectRegistry` publishes the renderer-safe state | `ProjectHost.connectionState`, catalog host-state notification, and `ProjectState` | Display the existing state. A disconnected retained session remains representable; Sessions does not connect it. |
| Retained terminal session | Main `TerminalSessionRegistry` | Existing root-qualified `list()` and exact `get()` are the authority; later projection work may add a read-only snapshot/change port at this owner | Read loaded records only. Do not expose `harnessSessionId`, raw `HostPath`, artifact identity, or a mutation method. |
| Live or exited PTY instance | Main `PtySupervisor` | `get()`, `list()`, `onExit()`, `onSessionIdentity()`, and renderer-generation checks | Adapt only safe liveness and an opaque instance handle. Do not attach an output stream, replay output, spawn, resume, kill, write, or resize for card projection. |
| Provider identity and structured telemetry | Main harness provider registry and the exact `PtySupervisor` entry | Provider capability descriptors, `HarnessSnapshot`, and the current PTY telemetry snapshot | Provider IDs stay opaque data. Providers observe and normalize; projection code never branches on `codex` or `claude-code`. |
| Host-multiplexed live provider observation | Provider-owned `HarnessTelemetryHubRegistry` per `(host, provider)` | Its exact-session subscription and empty-hub eviction | Reuse current terminal telemetry without creating a Sessions-only provider observer. The hub survives only while some named terminal consumer still demands it. |
| Cumulative token counters | Each bundled provider's `usageSnapshots` implementation | Provider-owned artifact qualification and normalization; `nonNegativeUsageCounter()` and safe summation/delta policy | Preserve provider snapshots and contributor accounting. Sessions does not request cumulative counters or import the GitHub agent-work ledger. |
| Attention and Working activity | Renderer terminal workspace model and `useTerminalAttentionController` | Existing `TerminalAttention`, `terminalActionableAttentionCount()`, and `terminalWorkingCount()` policy | Observe the current model; never reclassify output or provider turns. Working remains the deliberately imperfect generic input/output/idle heuristic. |
| Materialized terminal workspace and runtime | Renderer `TerminalWorkspaceRuntimeOwner`, `TerminalRuntimeRegistry`, and exact `TerminalRuntime` | Existing snapshot/subscription patterns and runtime identity | Add only a read-only observation port for already materialized runtimes. Projection does not retain or materialize a workspace. |
| Terminal presentation and event delivery | Exact `TerminalRuntime`, `TerminalSurfaceAttachment`, `TerminalEventRouter`, and `TerminalPane` | Existing reparent, visible/hidden presentation, bounded hidden delivery, fit, focus, and disposal behavior | Cards create no surface. Detail borrows the actual current surface through one qualified lease; it creates no pane, PTY, event route, or output copy. |
| PTY input and resize authority | Main `PtySupervisor` plus `RendererResourceScopes` and exact owner generation | Existing `pty:write` and `pty:resize` authorization for the current renderer-owned PTY | DOM placement grants no PTY authority. Only input emitted by the focused actual `TerminalPane` follows the existing route. |

Two narrow extractions are expected when later children need them:

- A main-internal terminal observation port reads `TerminalSessionRegistry`,
  `PtySupervisor`, `ProjectRegistry`, and provider snapshots without exposing their mutation
  APIs or sensitive identifiers.
- A renderer-internal runtime observation and surface-lease port reads exact existing
  `TerminalRuntime` instances without exposing workspace controllers or creating runtime.

Usage counter admission, safe summation, and provider snapshot normalization are one stable
concept. If they move out of the lifecycle-measurement module, both the contributor ledger
and runtime usage sampling depend inward on that provider-neutral concept; the runtime must
not depend on the contributor ledger.

This gate makes no change to Working. Its generic submitted-input/output/idle classifier
can sometimes be wrong, and Sessions must present that limitation rather than claiming
provider certainty. If product testing finds a blocking case, a focused follow-up belongs
to the existing renderer attention owner and ADR-019 policy.

## Projection and demand contract

### Snapshot and notification flow

1. The visible Sessions route declares one consumer to `SessionsProjectionCoordinator`.
2. The coordinator acquires a main observation lease qualified by renderer owner and
   generation plus a new demand generation. Main registers source notifications before
   capturing the initial safe snapshot so no transition can fall between snapshot and
   subscription.
3. The coordinator joins that snapshot with the current renderer runtime/attention
   snapshot by opaque terminal handle. A missing renderer fact means dormant,
   unmaterialized, unavailable, or stale according to the main fact; it is never an
   instruction to materialize.
4. Main source changes publish a monotonic revision to that exact lease. Renderer runtime
   changes publish through the existing external-store pattern. Repeated facts are
   deduplicated; gaps request a new current snapshot rather than guessing.
5. Leaving or hiding Sessions aborts in-flight snapshot work, disposes both subscriptions,
   and increments the demand generation. Main releases the renderer-scoped observation
   resource even if renderer cleanup cannot send a final message.

Project catalog, retained-session, PTY lifecycle, connection, and renderer runtime changes
are event-driven. They require no projection tick or usage-sampling cadence.
Provider freshness remains the `HarnessSnapshot` provenance and freshness contract rather
than a Sessions timer.

### Quiet hidden behavior

After the last Sessions consumer disappears, Sessions owns no provider subscription,
remote command or channel, helper process, timer, animation frame, chart tick, sample
buffer, IPC subscription, or Ghostty update loop. Shared provider telemetry may remain
alive only because its existing terminal consumer still declares demand. Hiding Sessions
does not stop that other consumer and does not stop a PTY.

The coordinator stores no overnight history. Retained sessions and registered workspaces
remain available from their existing owners when the view reopens. Sessions retains no
cumulative usage or moving-window sample buffer.

Opening Sessions never:

- materializes a terminal workspace or `TerminalRuntime`;
- connects an SSH host or opens a new transport;
- starts, resumes, replaces, retries, or closes a PTY;
- starts provider observation for every retained session;
- creates a terminal pane or surface for a card; or
- parses PTY output, terminal cells, titles, paths, or ambient latest provider state.

### Cumulative usage removal

Sessions has no cumulative-usage demand path. Removing the popover removes its renderer
subscriptions, the `sessions:usage-*` IPC contract and authority entries, main demand and
observation owners, and the dedicated PTY target resolver. No dormant runtime seam is
retained for a future consumer.

Provider-owned usage parsing, snapshots, telemetry, and provider-neutral arithmetic remain
available to their existing consumers. Contributor token capture and accounting retain
their separate owners; GitHub agent-work records are not a Sessions source. Local and SSH
context and compaction observation continue through the same existing `ProjectHost` and
provider boundaries.

## Exclusive terminal-surface lease

The exact `TerminalRuntime` remains the session surface owner. Its
`TerminalSurfaceAttachment` grants at most one attachment lease at a time; the
`TerminalWorkspaceRuntimeOwner` may resolve a safe terminal handle to that existing
runtime and never creates one during passive Sessions observation. Explicit Sessions
Interact for one retained persistent SSH session may materialize only that selected
target's existing runtime/attachment demand through `SessionsCommandPort` without
launching a replacement remote process, then borrow the resulting `TerminalPane`
surface through the same exclusive lease. The lease moves the actual retained
`TerminalPane` surface between its workspace container and one Sessions detail container.
It never creates a preview, second terminal pane, second PTY, copied transcript, provider
UI, or per-card surface.

Every surface operation is qualified by all of:

- the opaque hvir terminal handle;
- the current live PTY instance handle;
- the renderer owner and generation;
- a monotonic surface-lease generation; and
- the exact container object currently owned by that lease.

The attachment owner hides before reparenting, reapplies the requested presentation only
after the current container is installed, and uses the existing pane's fit, redraw,
animation, throttling, and hidden-output behavior. Focus, resize, and direct terminal input
are accepted only when every qualifier is current and that actual pane is visible and
focused. PTY write and resize continue through the existing current renderer/PTY generation
checks; the surface lease conveys no independent input capability.

Navigation away, Sessions hiding, window blur, renderer rollover, host disconnect, PTY
replacement or exit, terminal close, workspace removal, and owner disposal hide and revoke
the lease. A normal navigation return may acquire a new lease and restore the surface to
the exact workspace container if that workspace and runtime are still current. A stale or
removed workspace leaves the surface hidden under its runtime owner; it never reparents to
an approximate container. Cleanup is idempotent and a late attach, fit, focus, resize,
input, or return result from an expired lease is ignored.

When Sessions detail is absent, hidden, or in an unfocused window, it owns no Ghostty
render, update, fit, or animation loop. The PTY and bounded hidden output route remain live
under their existing owners.

The lease contract, controller, view, routing, input, focus, resize, and cleanup contain no
provider-name branch. Codex and Claude are not the architecture. Any current or future
bundled provider, Bare Shell, or Custom profile can use the same detail when the projection
truthfully reports that one exact live `TerminalPane`/runtime/PTY capability exists.
Provider-specific launch, recovery, telemetry, and topology behavior remains behind the
provider registry. This does not authorize a public plugin SDK or new extension boundary.

## Explicit terminal commands

Sessions offers New session at project headers and Change workspace in Interact through a
narrow command port, separate from `SessionsProjectionCoordinator`. The projection also
exposes the existing safe workspace catalog so projects with no sessions have launch controls;
these controls do not require rows or terminal owners for every worktree.

Opening a launch chooser reads the existing provider catalog, scoped profiles, and availability
for the exact registered project root. It neither selects nor materializes a workspace, resumes
recovery records, connects a host, or starts a process. Choosing a profile selects
that exact root through the existing main-owned workspace command, waits for its terminal
command owner, and adds one fresh session through the existing launch command. There is no
workspace picker or additional confirmation. Sessions remains visible and borrows the new
session's existing surface for Interact once the live instance becomes available.

Probe states are advisory in both launch surfaces and use the same terminal-owned labels.
Unchecked, stale, or failed probes do not override the existing launch owner's authority;
missing or changed profiles and actual launch failures retain its normal error behavior.
Both move entry points share the terminal-owned target selector and transfer admission guard.
Launch readiness and cancellation extend that guard's existing materialization path.

A workspace change resolves the exact observed session through the main-owned Sessions open
command before planning or confirming the existing terminal move. This establishes the source
workspace context without leaving Sessions or transferring mutation authority to the projection.
The move is qualified by the live PTY instance as well as the terminal and renderer owner.
The existing move coordinator retains recovery metadata, PTY/resource reassignment, web-pane
confirmation and cleanup, and rollback authority. Its original launch directory stays unchanged.
Renderer transfer owners retain model and surface ownership; Interact reacquires its lease in
the resulting workspace and displays that current context.

Command views depend on the Sessions command port; the terminal capability's named command
coordinator implements it using existing workspace, host-connection, profile, launch,
persistent-SSH lifecycle, and transfer ports. Shared contracts depend on no renderer or
main implementation. Runtime and erased imports obey the same directions, enforced by the
existing process rules and a focused command-contract rule.

For persistent SSH sessions (ADR-097), `SessionsCommandPort` additionally exposes explicit
Reconnect, retained-session Interact, and unresolved-termination resolution commands:

- Passive Sessions opening, hovering, selection, and detail observation remain strictly
  read-only and never connect a host, request authentication, materialize a workspace, or
  attach a remote session.
- Explicit Reconnect and Interact validate the opaque target with main
  (`sessions:persistent-action`), coalesce overlapping commands per exact host and terminal
  handle so duplicate attachment work or authentication prompts do not occur, delegate host
  connection to the existing host owner when disconnected, materialize only the selected
  target's runtime/attachment demand without starting sibling dormant rows or a fresh remote
  process, and borrow the resulting exclusive surface lease for Interact.
- Explicit termination resolution (`Retry termination` / `Terminate remote` and explicit
  confirmed `Forget from hvir`) delegates opaque targets to main's persistent SSH lifecycle
  owner so offline closes, closed or dismissed workspaces, and removed projects retain a
  visible resolution path without leaking raw host paths, tmux targets, socket paths, or
  remote incarnation values into Sessions IPC or presentation.
- Cancellation, hiding, departure, workspace switching, renderer rollover, and competing
  leases revoke only the requesting view's pending demand and presentation authority; shared
  host connections, other consumers, surviving remote processes, and already-admitted main
  termination work remain intact.

Each command checks exact workspace identity and current connection/selection before delegating.
Cancellation, hiding, departure, and stale results revoke pending UI work. A move or
termination that already committed still reconciles its owners after the requesting view
departs; navigation never stops the live session.

## Provider topology feasibility

The evaluated status vocabulary is:

- **supported**: exact, read-only, content-free, demand-scoped, and safely revocable for
  the native hvir terminal on both local and SSH hosts;
- **unavailable**: the qualifying contract exists, but the current bounded environment
  cannot exercise or verify it; and
- **unsupported**: the documented contract itself violates an accepted boundary or
  requires a prohibited architecture.

| Candidate | Exact correlation and fields | Lifecycle and failure | Process, configuration, and hosts | Result |
| --- | --- | --- | --- | --- |
| Codex App Server | Exact thread read plus parent/ancestor filters and subagent source kinds | Runtime state covers threads loaded by that App Server; an independently active native TUI appears `notLoaded` | Local or SSH use requires a separate App Server and a TUI launched through `--remote`; server/transport failure would become part of the terminal lifecycle | **Unsupported** |
| Claude Code hooks | `session_id`, `agent_id`, and `agent_type` correlate exact start/stop events | No complete content-free failure/interruption contract; the stop event always includes response and artifact-path fields | Inline `--settings` is launch-scoped rather than persistent, but cannot be revoked on Sessions hide; SSH also requires a safely cleaned remote event sink that is not available | **Unsupported** |

### Codex App Server — unsupported

The current [Codex App Server documentation](https://learn.chatgpt.com/docs/app-server)
provides exact thread reads, runtime status, loaded-thread notifications, subagent source
kinds, and experimental exact `parentThreadId`/`ancestorThreadId` filters. Those fields are
sufficient for an app-server-owned client to model descendant threads.

They do not observe the runtime of an independently launched native TUI. App Server is a
long-lived process with its own loaded-thread set. The documented way to connect the TUI
is to launch `codex app-server` and then launch the TUI with `codex --remote` against that
server. Doing so solely for Sessions topology would make App Server part of every Codex
terminal's launch, transport, authentication, failure, and recovery contract. On SSH it
would additionally require a remote process plus a protected socket or forwarded transport.
That is precisely the process and launch change this gate excludes.

This is decisive rather than an environment-only absence: exact persisted correlation is
available, but live native-TUI topology is not. Codex topology remains unsupported until
the existing native TUI exposes a provider-owned, read-only attachment that shares its
live descendant/runtime state without adding App Server as a Sessions-only process or
replacing the TUI launch contract.

### Claude Code hooks — unsupported

The current [Claude Code hooks documentation](https://code.claude.com/docs/en/hooks)
defines exact `SubagentStart` and `SubagentStop` events. Both carry the parent
`session_id`, unique `agent_id`, and `agent_type`; stop additionally carries the subagent
artifact path and final assistant response. A launch-scoped hook can avoid writing user or
repository settings, but that does not satisfy demand-scoped cleanup.

The source still fails the accepted boundary:

- `SubagentStop` unconditionally delivers provider response content and transcript paths;
  hook configuration has no documented field projection that can make the event source
  content-free before an hvir-owned handler receives it.
- Launch-scoped hooks stay active for the whole Claude session. Hiding Sessions cannot
  remove one hook from the live TUI, so later subagent events continue to spawn hook work
  after the last Sessions consumer disappears.
- The documented start/finished pair is not a complete content-free failure,
  interruption, resume, and disconnect protocol.
- Hooks execute wherever Claude Code runs. An SSH implementation would need an event sink
  or executable on the remote host and a cleanup contract that survives transport loss.
  No qualifying service-free, safely revocable design is documented or currently owned by
  `ProjectHost`.

Claude topology may be reconsidered only if the bundled provider can attach and detach an
exact current-session observer on demand, select a content-free event schema before hvir
receives it, report a complete lifecycle, and cleanly revoke the same design through
`ProjectHost` on local and SSH hosts. Persisting or silently editing settings, scanning
subagent artifact directories, parsing transcripts, or accepting raw hook payloads is not
a substitute.

### Epic effect

No evaluated provider qualifies, so provider topology and per-subagent usage attribution
must be deferred from the current epic. Later work must not infer relationships from
paths, terminal titles, timing, current directories, ambient latest state, or provider
content. This result does not block the global Sessions projection, overview, or live
terminal detail. Cumulative-usage presentation and its dedicated demand path have since been removed.

This architecture gate itself changes documentation only and therefore adds no runtime
observer, process, timer, buffer, IPC channel, surface, or test fixture.

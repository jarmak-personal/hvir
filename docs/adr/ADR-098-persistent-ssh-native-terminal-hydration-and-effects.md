# ADR-098: Persistent SSH attachment hydration, native terminal effects, attention, and image leases

> Lifecycle: Active
> Supersedes: [ADR-009](ADR-009-hierarchical-attention.md) | partial | Idle-after-submission Ready timing during persistent SSH detachment: detached transport silence pauses the idle timer without raising Ready while offline, and application restart drops unavailable in-memory turn evidence; submission boundaries, focus clearing, signal priority, parent/OS rollups, and local attention remain unchanged.
> Supersedes: [ADR-019](ADR-019-working-output-is-not-actionable-attention.md) | partial | Unqualified silence-to-Ready timing during persistent SSH detachment: detached transport silence neither completes an armed turn nor asserts live Working progress, and restart drops unavailable turn evidence; local attention, submission boundaries, focus clearing, and rollups remain unchanged.
> Supersedes: [ADR-026](ADR-026-explicit-ssh-image-paste.md) | partial | Renderer-scoped workspace lease removing already-inserted SSH staged images on renderer revocation, disconnect cleanup, or application shutdown only for surviving persistent SSH sessions; explicit gesture, RemoteImagePasteCoordinator ownership, private storage, 24-hour and per-host 16-image/64-MiB caps, eventual-cleanup limitation, and local fallback remain unchanged.
> Supersedes: [ADR-035](ADR-035-bounded-osc52-clipboard-write.md) | partial | Liveness-only gating of OSC 52 clipboard writes during main-owned persistent SSH hydration feeds, which suppress historical OSC 52 writes even while the attachment transport is live; bounded live OSC 52 text writes, strict refusal of OSC 52 reads, main clipboard authority, and local behavior remain unchanged.
> Supersedes: [ADR-086](ADR-086-native-terminal-state-and-presentation.md) | partial | One native terminal state per process lifetime only for persistent SSH sessions: each SSH attachment generation allocates a fresh native libghostty state with bounded pre-attach normal-screen scrollback hydration; native-host crash containment, sole engine ownership, and local state lifetimes remain unchanged.
> Supersedes: [ADR-088](ADR-088-native-terminal-input-and-reply-completion.md) | partial | Unconditional dispatch of drained parser replies to the captured PTY writer only during main-owned persistent SSH hydration feeds, which drain and discard historical replies before switching to live reply dispatch.
> Supersedes: [ADR-089](ADR-089-native-terminal-effect-authority.md) | partial | Liveness-only gating of transient native effects only during main-owned persistent SSH hydration feeds, which suppress historical OSC 52 writes and BEL/OSC 9 attention while permitting latest title metadata retention before live attachment output begins.
> Supersedes: [ADR-096](ADR-096-native-terminal-cutover.md) | partial | Prohibition on reconstructing terminal state from partial output only for bounded pre-attach normal-screen scrollback hydration into a fresh native libghostty state on persistent SSH reattachment to a surviving remote tmux process; sole libghostty engine ownership, verified packaging, and no crash reconstruction after native-host loss remain unchanged.

## Context

Reattaching to a surviving remote tmux session ([ADR-097](ADR-097-ssh-persistent-terminals-via-tmux.md))
must restore a usable terminal through hvir's sole native `libghostty` engine
([ADR-096](ADR-096-native-terminal-cutover.md)) without replaying historical side effects,
manufacturing attention, deadlocking remote output under local backpressure, or prematurely
deleting staged images that a surviving remote composer still needs to read at submission.

Ordinary `tmux attach-session` repaints only the current visible screen and, by default, enters
the outer terminal's alternate screen (`smcup`), which hides native scrollback. Meanwhile,
pre-attach scrollback hydration feeds historical ANSI bytes through `libghostty` that could
otherwise emit stale terminal replies, repeat OSC 52 clipboard writes, or fire historical
bells. Finally, `RemoteImagePasteCoordinator` previously tied staged SSH image deletion to a
renderer-scoped workspace lease that cleared files on renderer revocation or application quit.

## Decision

### Ordinary tmux attachment and bounded scrollback hydration

Persistent SSH terminals use ordinary `tmux attach-session` (not control mode) with the
isolated server configured for `default-terminal` set to the probed remote terminfo
(`tmux-256color`, falling back to `xterm-256color` when `tmux-256color` is absent, and failing
closed with an actionable refusal when neither exists), `terminal-features` enabling `RGB`,
`extkeys`, `hyperlinks`, `clipboard`, and `sync` for `xterm-256color`, `terminal-overrides`
disabling outer `smcup@:rmcup@` so `libghostty` stays on its native normal screen for
scrollback, selection, links, and search, `allow-passthrough on`, `set-clipboard on`,
`extended-keys always` with `extended-keys-format csi-u`, `focus-events on`, `set-titles on`
with `set-titles-string '#T'`, `window-size latest`, `status off`, `mouse off`, `escape-time 0`,
`history-limit 5000`, and `remain-on-exit on`.

Each SSH attachment generation allocates a fresh native `libghostty` state in
`NativeTerminalSessions`, bound to that attachment generation and disposed on detachment
without terminating the remote tmux session. Local terminals and native-host crash containment
remain unchanged under [ADR-086](ADR-086-native-terminal-state-and-presentation.md) and
[ADR-096](ADR-096-native-terminal-cutover.md); this decision does not authorize reconstructing
native state after a utility-host crash.

To avoid an unguarded pre-attach capture gap where burst output produced between capture and
attachment could be silently omitted, the SSH persistence backend opens the atomically
incarnation-checked `tmux attach-session` PTY channel first while holding incoming attach bytes
in a bounded local pre-hydration buffer (`128 KiB`). Once the client registers on the isolated
server, one atomic single-turn tmux control invocation collects pane metadata
(`#{history_size}`, `#{history_limit}`, `#{alternate_on}`, `#{pane_title}`, `#{pane_dead}`,
`#{pane_dead_status}`, `#{pane_dead_signal}`), captures bounded normal-screen scrollback above
the visible viewport (`capture-pane -t <pane_id> -p -e -J -S -2000 -E -1`, capped at 2,000
lines and 1 MiB UTF-8), and issues `refresh-client -t <client_tty>` in the same tmux server
turn. Hydration feeds that bounded scrollback into the fresh native state so it scrolls above
the viewport, followed by releasing the buffered and live `tmux attach-session` stream, which
clears only the visible viewport (`\x1b[H\x1b[2J`) and repaints the current normal or alternate
screen, cursor, and active modes without corrupting the viewport. Under extreme concurrent
bursts exceeding tmux's 5,000-line `history-limit`, the 2,000-line / 1 MiB capture cap, or the
128 KiB local pre-hydration buffer, older scrollback is bounded/truncated and disclosed
explicitly via `historyTruncated` (never claiming an unbounded zero-loss transcript or implying
process exit); brief concurrent lines scrolled during the attach handshake may overlap at the
scrollback boundary without corrupting the repainted viewport.

### Main-owned hydration provenance and backpressure

`NativeTerminalSessions` distinguishes main-owned hydration feeds from live stream output:

- **Reply fence (ADR-088):** Hydration feeds run through the existing sole reply consumer,
  which drains and discards every terminal-generated reply produced during hydration rather
  than writing historical replies to the remote PTY. Live reply dispatch begins only once live
  `tmux attach-session` bytes start (allowing tmux's live DA/capability queries to complete
  normally).
- **Effect authority (ADR-089, ADR-035):** During hydration feeds, `NativeTerminalEffectPolicy`
  suppresses all transient side effects (OSC 52 clipboard writes, BEL, and OSC 9 attention)
  regardless of transport liveness, while still permitting latest title and working-directory
  metadata retention. Live OSC 52 writes (never reads) and live bells resume once live output
  begins.
- **Backpressure and remote progress:** `PtyTerminalOutput` keeps its existing bounded
  per-session (`128 KiB`) and aggregate budgets and `pause()`/`resume()` flow control on the
  SSH attachment channel. Because tmux independently consumes pane PTY output even when no
  client is attached or an attached client's PTY is stalled, local backpressure or attachment
  teardown cannot stall the remote workload. User input, paste, and resize remain bound to the
  current attachment generation; uncertain writes fail closed and are never replayed.

### Attention across persistent SSH detachment and restart

The existing provider-independent attention owner retains submission boundaries, focus
clearing, and parent aggregation:

- **Same application lifetime:** An armed in-memory submission boundary (`Working`) survives
  SSH detachment, but detached transport silence is paused and never advances the idle timer
  to `Ready` while offline, nor does the UI claim live `Working` progress while disconnected.
  Once exact reattachment completes hydration and enters live output, the armed turn resumes
  normal live idle observation (either continuing `Working` on fresh live output or firing
  `Ready` once after the configured idle threshold if the remote turn became quiet during the
  outage).
- **After application restart:** In-memory turn state is unavailable. hvir neither persists
  speculative turn state nor manufactures `Working`, `Ready`, or `bell` from hydrated
  scrollback or redraw bytes. Reattached terminals start quiet until a fresh live user
  submission or fresh live bell occurs.

### Persistent SSH staged image leases

For persistent SSH terminals, `RemoteImagePasteCoordinator` separates in-flight paste
invocation authority (which remains bound to the active renderer owner, generation, and live
SSH attachment generation) from the post-insertion file lease of a successfully pasted image.
Staged images for persistent SSH terminals use `${TMPDIR:-/tmp}/hvir-$UID/image-paste/paste.<random>/image.png`
(falling back to `/tmp` when `TMPDIR` is unsafe or relative, avoiding `$XDG_RUNTIME_DIR` so
files survive Linux `Linger=no` last-SSH-connection teardown).

Once a path is inserted into a persistent SSH session, its file lease binds to the exact
persistent SSH session incarnation through `terminal-lifecycle-contract.ts` rather than the
renderer workspace lease. The staged PNG survives SSH disconnect, renderer revocation, and
application shutdown so a surviving remote composer can reread it at submission. Retention
remains strictly bounded by [ADR-026](ADR-026-explicit-ssh-image-paste.md)'s 24-hour TTL and
per-host 16-image / 64-MiB capacity across application restarts: storage reconciliation counts
surviving `<24h` `paste.*` leaves against host capacity and reaps expired leaves without
resetting age or limits on restart. Explicit session termination, confirmed process loss,
workspace dismissal, or host/project removal releases the session's image leases for bounded
cleanup on a reachable host, retaining ADR-026's documented eventual-cleanup limitation when
the host remains offline. Retaining an image never authorizes another clipboard read, path
insertion, or composer submission.

Detailed protocol sequences, bounds, and child handoffs live in
[the SSH persistent terminal contract](../ssh-persistent-terminals.md).

## Consequences

Reattached SSH terminals preserve native Ghostty scrollback, search, selection, OSC 8 links,
truecolor, CSI-u modified keys, bracketed paste, titles, and live OSC 52 writes without
replaying stale clipboard writes, bells, or terminal replies. Remote workloads continue
making progress even during high output with no reader or a stalled attachment, and already
inserted images remain readable by surviving remote composers across disconnects and restarts.

Disabling outer `smcup`/`rmcup` trades tmux's own alternate-screen wrapper for native Ghostty
scrollback and search; when an inner full-screen application does not enable mouse reporting,
wheel scrolling scrolls Ghostty's scrollback while keyboard navigation controls the inner app.
Rapid batched redraws may skip intermediate lines on the outer client while tmux retains them
in its bounded 5,000-line pane history for the next reattachment. Cross-restart image-lease
accounting adds one bounded reconciliation read of the private `image-paste/` directory rather
than creating a second durable registry.

## Rejected alternatives

- **Using tmux control mode (`-CC`):** Replaces ordinary VT attachment with a second stateful
  command/notification protocol and shifts screen/mode synthesis into hvir without solving a
  requirement ordinary attachment plus bounded hydration cannot meet.
- **Leaving outer `smcup` enabled on tmux attach:** Forces `libghostty` into alternate-screen
  mode for every SSH terminal, breaking native scrollback, mouse-wheel history, and ADR-094
  normal-buffer search.
- **Reusing one native `libghostty` state across SSH disconnects:** Leaves stale parser modes,
  cursor state, and duplicate lines when tmux repaints on reattach, and couples utility-host
  memory to arbitrarily long disconnected periods.
- **Clearing armed turn state on every disconnect or firing Ready during offline silence:**
  Either drops genuine quiet-turn completion during brief roaming outages or manufactures false
  Ready alerts from Wi-Fi drops.
- **Removing staged SSH images on renderer revocation or app quit:** Breaks composer submission
  when a surviving Codex or Claude session rereads the pasted path after disconnect or restart.
- **Adding a separate persistent image-lease database or remote cleanup daemon:** Duplicates
  durable state and violates ADR-010's daemon-free boundary.

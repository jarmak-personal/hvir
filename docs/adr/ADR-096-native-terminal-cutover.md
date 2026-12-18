# ADR-096: Native terminal as the sole engine

> Lifecycle: Partially superseded
> Supersedes: [ADR-086](ADR-086-native-terminal-state-and-presentation.md) | partial | Retention of the web engine as a compatibility route.
> Supersedes: [ADR-095](ADR-095-native-terminal-development-setup.md) | partial | Legacy development command and packaged engine selection.
> Superseded by: [ADR-098](ADR-098-persistent-ssh-native-terminal-hydration-and-effects.md) | partial | Prohibition on reconstructing terminal state from partial output only for bounded pre-attach normal-screen scrollback hydration into a fresh native libghostty state on persistent SSH reattachment to a surviving remote tmux process; sole libghostty engine ownership, verified packaging, and no crash reconstruction after native-host loss remain unchanged.

## Context

A parallel browser engine requires a second parser, input adapter, dependency update
workflow and behavior contract. A live terminal cannot be reconstructed from partial output.

## Decision

Use libghostty for development and packaged terminals. Validate the bundled library and
bindings before installed startup. Keep GPU and bounded pixel presentation on the same
native state. A presentation change preserves the supervised PTY and its owner.

This decision takes effect only after maintainers accept coverage for previously
supported configurations, including XWayland, and recovery when neither native
presentation mode is available. An unresolved gap blocks retirement.

## Consequences

Both presentation routes require a working native renderer. Surface preparation failures
before spawning a shell. Preserve provider-owned recovery data and settings across package
updates. Rollback uses the previous verified application package after shutdown.

## Rejected alternatives

A permanent engine switch duplicates qualification work. Switching engines during a session
would lose parser state and could deliver input twice.

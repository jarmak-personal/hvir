# ADR-101: User-selected file transfer sources, replacement confirmation, and lifted caps

> Lifecycle: Active
> Supersedes: [ADR-030](ADR-030-bounded-project-file-operations.md) | partial | External-source registered-project exclusion, non-replacing transfer collision rule, and hard entry, depth, and wall-clock caps for user-selected transfers.
> Supersedes: [ADR-085](ADR-085-picker-scoped-ssh-downloads.md) | partial | Non-replacing collision rule and inherited ADR-030 entry, depth, and wall-clock limits for SSH downloads.

## Context

Under [ADR-030](ADR-030-bounded-project-file-operations.md) and
[ADR-085](ADR-085-picker-scoped-ssh-downloads.md), hvir's main-owned project-file operation
coordinator handles uploads (external copy and move) and SSH downloads through one verified
transfer pipeline. Four original guardrails interrupt ordinary user-selected transfers:

- Excluding every local source inside or containing a registered project rejects uploading a
  selected file or directory from a registered local project to an SSH workspace.
- Failing every existing destination as a non-replacing conflict forces users to delete or
  rename targets manually before re-transferring.
- Hard 4,096-entry, depth-32, and ten-minute wall-clock caps abort legitimate large repository
  subtrees and slow remote transfers even while streaming remains bounded and cancellable.

At the same time, user-selected transfers must still preserve single-operation authority,
host-qualified confinement, same-host data safety, symbolic-link protection, clean
replacement without silent directory merging, and renderer responsiveness.

## Decision

### User-selected sources and same-host overlap protection

Explicit external copy gestures (clipboard paste and external drop) admit any canonical
disk-backed regular file or directory selected by the user, including entries inside or
containing a registered local project. Explicit external move admits canonical regular files
and directories inside a registered local project while continuing to refuse registered
project roots and ancestors containing a registered project root so recoverable Trash cannot
remove an active workspace root. SSH downloads continue to admit any picker-selected local
directory, including directories inside a registered local project.

Before any conflict prompt or staging work, the coordinator blocks same-host overlap:

- self-copy (`source === destination`);
- copying a directory into itself or one of its descendants; and
- copying onto an existing destination that contains the selected source.

Blocked overlaps report `skipped` with no filesystem effect. Cross-host transfers (for
example, local registered project to SSH workspace or SSH workspace to local registered
project) remain distinct hosts and are permitted.

### Explicit replacement confirmation and clean swap

When a user-selected upload (`copyExternal`, `moveExternal`) or SSH download (`download`)
encounters an existing destination entry—either before staging or after a publication race—the
coordinator pauses that item in an `awaiting-conflict` phase with an opaque conflict ID bound
to the active `(owner, operationId, generation)` identity and asks the user to choose
`Replace`, `Skip`, or `Cancel`.

- **`Skip`** leaves the existing destination unchanged, marks that item `skipped`, and allows
  unrelated batch siblings to continue.
- **`Cancel`** aborts the operation, marks that item and remaining unstarted siblings
  `cancelled`, and preserves already-completed siblings.
- **`Replace`** stages and verifies the incoming entry completely under a hidden
  `.hvir-import-*` sibling, moves the existing destination aside atomically to an exact hidden
  `.hvir-import-replace-*` sibling, publishes the verified staged entry into place, and hands
  the exact backup path to the coordinator's bounded staging-cleanup owner
  (`ProjectFileStagingCleanup`) for asynchronous removal rather than merging directories or
  blocking settlement on recursive backup deletion.

If publication fails after the existing destination has been moved aside, the coordinator
immediately restores the backup. If restoration also fails, the backup is preserved untouched
and its exact path is reported in the failed item result. Revocation, workspace closure,
project closure, host disconnect, or explicit cancellation while awaiting a decision aborts
the waiter immediately without modifying the destination. Non-transfer operations (`create`,
`rename`, `move`, `duplicate`) retain ADR-030's non-replacing conflict rule.

### Symbolic links

Recursive transfer traversal continues to inspect entries with `lstat` and never follows or
recreates symbolic links. A selected top-level symbolic link or a directory tree containing a
symbolic link is `skipped` with the offending relative path reported clearly, no partial
destination is published, and unrelated selected batch siblings continue.

### Lifted transfer caps with preserved streaming bounds

Ordinary user-selected transfers (`copyExternal`, `moveExternal`, `download`) lift ADR-030's
hard 4,096-entry, depth-32, and ten-minute wall-clock caps. Traversal runs iteratively off the
render thread with periodic event-loop yields, file streaming stays sequential within bounded
64 KiB backpressure chunks and existing stream-concurrency limits, verification streams each
entry into an incremental canonical SHA-256 manifest digest without duplicating full manifest
arrays or calling synchronous whole-manifest `JSON.stringify`, and transfers emit throttled
phase-labeled progress (`scanning`, `transferring`, `finalizing`, `verifying`) while remaining
cancellable and revocable at every stage.

The 256-entry top-level selection limit, 1 MiB clipboard payload bound, per-workspace and
application active-operation bounds, and 256-path per-host staging-cleanup bound remain in
effect. Non-transfer operations (including permanent recursive deletion and extension-requested
Trash) retain ADR-030's finite entry, depth, and deadline limits.

## Consequences

Users can upload files and directories directly from registered local projects to SSH
projects, download SSH entries directly into registered local projects, intentionally replace
existing files or folders without manual pre-deletion, and complete deep, wide, or slow
transfers without arbitrary cutoffs. Clean backup-swap replacement guarantees that replacing
a directory never leaves stale files behind from a silent merge and never destroys the prior
destination if staging or verification fails.

Replacing an existing entry still requires the destination filesystem to hold the staged copy
briefly alongside the displaced backup until backup removal completes. If a remote host
disconnects between publication and backup removal, the hidden backup enters the existing
bounded reconnect-cleanup queue rather than risking unsafe prefix scavenging.

## Rejected alternatives

- **Silently merging directories or overwriting in place.** Merging leaves orphaned files
  behind and in-place overwrites can corrupt existing data if a transfer fails or is cancelled
  mid-stream.
- **Unconditionally deleting the destination before staging.** A transfer failure, verification
  mismatch, or cancellation would destroy the user's existing data.
- **Following or recreating symbolic links during recursive copy.** Symbolic links can escape
  selected roots, break cross-host semantics, and prevent truthful external-move verification.
- **Raising the hard caps to larger arbitrary constants instead of lifting them.** Larger
  fixed caps still fail legitimate wide trees or slow WAN SSH links while providing no safety
  that bounded streaming, iterative traversal, cancellation, and revocation do not already own.
- **Reusing replacement confirmation for `create`, `rename`, `move`, and `duplicate`.** Those
  in-workspace operations keep their focused non-replacing dialogs and error semantics.

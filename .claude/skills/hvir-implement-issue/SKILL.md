---
name: hvir-implement-issue
description: Implement one already-aligned hvir GitHub issue with product and architectural diligence. Use only when implementing an existing GitHub issue number or one direct epic child. Do not invoke for direct/ad-hoc maintainer requests with no governing issue — handle those directly on a normal branch/worktree under AGENTS.md. Use hvir-implement-epic instead for top-level epic coordination.
---

# Implement an hvir issue

Implement the governing issue without allowing its proposed solution to bypass hvir's
product constraints or architecture. Spend real effort on ownership and decomposition
before editing; raise material concerns while they are still cheap to resolve.

## Require an aligned issue

This skill owns the issue-driven workflow. Start from an issue number plus its current, aligned
problem statement, desired outcome, and acceptance criteria.

If the maintainer asked for a direct change without an issue, do not use this skill and do not
block on creating an issue — work directly on a normal branch or worktree under `AGENTS.md`
(offering `hvir-create-issue` once only when the request is broad, ambiguous, or crosses core
product or ADR boundaries and the maintainer has not already confirmed direct mode).

When working in issue-driven mode without an aligned issue yet, stop and offer
`hvir-create-issue` before implementation. Run a large epic through `hvir-implement-epic`, which
coordinates independently deliverable child issues instead of producing one giant implementation
pull request.

Read `AGENTS.md`, `docs/design.md`, the relevant `CONTRIBUTING.md` sections and ADRs, and the
governing issue. Reuse unchanged context already read in this interaction; a correction needs
the changed requirement, source, and evidence, not repeated onboarding. Resolve these questions
before changing files:

- What user or contributor outcome is being implemented?
- Is the issue aligned with the current product boundaries and accepted decisions?
- Which requirements are settled, and which comments are still exploratory?
- Is a new or superseding ADR required before implementation?
- Is this issue small enough for one focused pull request?

If an answer could materially change product behavior, ownership, authority, or scope,
surface it and pause for alignment. Otherwise state the assumption and continue.

## Select the delivery path and isolated worktree

Supply credentials through the environment described in `docs/project-management.md`. Plan the
complete startup, review the result, then apply a freshly recomputed plan:

```sh
npm run issue:start -- --issue <number> --json
npm run issue:start -- --issue <number> --apply --json
```

The command refreshes/prunes remote refs, reads the normalized issue, parent, expected base,
deterministic branch and worktree, planning state, and open PRs, conservatively reconciles prior
workflow-owned issue worktrees, creates or reuses the selected worktree, and prepares locked
dependencies. Planning changes only remote-tracking refs. Apply retains partial or ambiguous state
with reasons and never mutates Project membership or Kind. Successful apply sets Status to
In Progress through its existing owner.

- Use `origin/main` when context selects ordinary delivery with base `main`. Target `main`. Add
  `Closes #<number>` to the PR.
- When context selects epic-child delivery, read
  [`references/epic-delivery.md`](references/epic-delivery.md) completely and follow it. Use the
  exact epic base from context.

Stop on context conflicts. Only an authorized `hvir-implement-epic` coordinator may create the
first epic branch; a child returns that missing-branch blocker instead of creating it. The startup
command itself never creates or pushes an epic branch. Successful apply sets the selected issue
In Progress through the existing Status owner. Record the returned issue, parent, PR base,
start ref, branch, worktree, selected HEAD, and delivery path before work begins. After selection,
perform all reconnaissance, edits, checks, commits, and push operations from that worktree.

## Perform architecture reconnaissance

Inspect before planning:

1. Trace the current behavior end to end across renderer, preload, main, workers, and host
   adapters as applicable.
2. Identify the existing product-capability owner, stable public seam, and resource owner.
3. Search for semantically equivalent policies, helpers, types, validators, subscriptions,
   cleanup paths, and tests. Search by behavior as well as by the proposed symbol names.
4. Inspect callers and neighboring features so a locally convenient change does not create
   a reversed dependency or duplicated authority.
5. Run `npm run architecture:report` and inspect `scripts/architecture-hotspots.json` before
   adding responsibility to a named hotspot or composition root.
6. Locate tests at the seam that owns the behavior and higher-altitude coverage for Electron,
   Chromium, process, lifecycle, SSH, or real-transport contracts.

Give the user a compact pre-implementation assessment: proposed owner, dependency direction,
reuse opportunities, lifecycle implications, test altitude, and any concern that needs a
decision. Do this before substantive edits.

Apply the [structural trigger and architecture constraints](../../../CONTRIBUTING.md#record-architecture-constraints-when-structure-changes)
to the actual implementation shape. For triggered work, compare the aligned issue's accepted
constraint record with reconnaissance. A structural child also consumes its epic's accepted common
constraints. Missing constraints or a changed owner, direction, or required exception return to
issue alignment before the affected work proceeds. Do not add an independent review or publish
an issue automatically.
Use [ADR-040](../../../docs/adr/ADR-040-complete-source-budgets-and-dependency-policy.md) and the
[budget](../../../docs/architecture-budgets.md) and [dependency](../../../docs/architecture-dependencies.md)
guides for the existing policy and enforcement commands. New exceptional budgets or other
relaxations require the separate accepted policy path; implementation prose and commit ordering
cannot authorize them. Work without a structural change needs no extra architecture section.

## Design the smallest coherent change

Follow ADR-014 and the public seams in `AGENTS.md`:

- Organize by product capability. Entry points and roots construct, wire, start, and dispose;
  they do not absorb workflows or feature policy.
- Keep dependency direction inward toward stable policy and narrow ports. Concrete Electron,
  filesystem, Git, PTY, provider, preview, and SSH behavior stays at the edge.
- Put cross-feature workflows in explicitly named coordinators with narrow ports. Do not add
  service locators, generic `utils`, or catch-all `services` modules.
- Extract shared behavior when multiple consumers represent the same stable concept. Place it
  at the lowest layer both consumers may depend on, give it a domain name, and test its policy
  once. Similar-looking code with different ownership or authority may be intentionally
  separate; explain that decision instead of forcing reuse.
- Do not split files merely to satisfy line counts. Split responsibilities, policy, effects,
  adapters, and views along ownership boundaries.
- Model resource lifetimes explicitly. Revocation must reject late async completion; disposal
  must be idempotent and reverse ownership order.
- Keep every project path host-qualified and preserve local/SSH parity through `ProjectHost`.
- Keep heavy work off the render thread and harness-specific behavior behind providers.

Prefer a sequence of focused changes that each leaves the system coherent. If the work reveals
separable prerequisites or cleanup, propose additional issues rather than silently expanding
the current one.

## Implement and verify

Preserve unrelated work in the tree. Add or update tests at the owning seam as behavior is
implemented. Test pure policy directly, consumers through narrow fake ports, adapters at their
immediate external boundary, and environment contracts at integration or smoke altitude.

Run the most focused checks during development. Treat `npm run verify` as a mandatory
pre-commit gate: run it after the final changes and do not commit, push, or open a pull request
until it passes. A passing run from before later edits is stale and does not satisfy the gate.

After verification passes, commit the exact candidate. If the candidate changes, run the relevant
focused checks and a fresh `npm run verify`. Commit the final candidate before the pre-push gate.

Push without `--no-verify` so `.githooks/pre-push` runs the typechecks and local-platform
Electron smoke. If the repository hook is not installed, run `.githooks/pre-push` directly
before pushing. Do not bypass a failure to spend GitHub Actions minutes discovering the same
problem. Fix and rerun the check, or stop and report an environment blocker to the user.

Use the capacity, real-host, packaged, or full gauntlet checks when the issue's acceptance
criteria require those environments. Report exact results and any unverified environment
honestly.

A successful normal push establishes candidate identity, not acceptance. Complete the audit and
handoff below. Corrections use the same implementation and verification gates.

## Publish and hand off

Use the user's authority to open or update an ordinary pull request. For an epic child, follow
`references/epic-delivery.md` only through focused child pull-request preparation. The
`hvir-implement-epic` coordinator owns child integration, closure checks, cumulative delivery,
and cleanup; never perform those responsibilities from this skill.

Before handing off:

1. Inspect the complete diff for duplicated policy, misplaced authority, widened public APIs,
   missing cleanup, and accidental scope growth.
2. Re-run `npm run architecture:report`; explain intentional growth even when it is below a
   blocking threshold.
3. Check every acceptance criterion against code and evidence. For structurally triggered work,
   verify the accepted constraint record against the final implementation and focused evidence.
   Reuse existing rules where sufficient; retain the accepted reason and ownership evidence when
   no meaningful new automated direction rule was needed. Passing a source budget does not replace direction or
   ownership review, and neither can waive a blocking check.
4. Confirm that the mandatory pre-commit verification and pre-push gates passed after the final
   changes.
5. Prepare a concise pull-request summary with the relationship selected by the delivery path,
   architecture and reuse decisions, risks, and verification.

Open or update a pull request when the user requests it or an authorized epic coordinator launches
the child. Report unresolved architecture or validation concerns as blockers.

Read [`references/contributor-status.md`](references/contributor-status.md) and obtain the compact
status once the candidate and PR are stable. Optional capture owns its own bookkeeping.

Return a compact implementation handoff for both ordinary and epic-child work. Include:

- issue number and native parent, if any;
- completing model family for review selection;
- exact start base and candidate commit SHAs;
- pull-request number, base, head branch, and recorded head SHA;
- changed product owners, authoritative seams, and actual write set;
- final `npm run verify` and pre-push evidence;
- the tool's Tokens, Project, and Acceptance summaries;
- CI and external-review state;
- deviations from the issue or expected architecture; and
- blockers or unresolved concerns.

An ordinary handoff goes to the maintainer. An epic-child handoff goes to the coordinator, which
validates the evidence and applies `hvir-review-code` selection policy. This skill does not invoke
that review merely because it is implementing an epic child.

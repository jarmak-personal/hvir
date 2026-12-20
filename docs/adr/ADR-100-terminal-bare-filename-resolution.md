# ADR-100: Terminal bare filename resolution

> Lifecycle: Active

## Context

Agents frequently report modified files by bare name without a directory prefix (for example,
`design.md` when the file lives at `docs/design.md`). Under
[ADR-045](ADR-045-explicit-outside-project-viewing.md), explicit terminal file activation
resolves relative paths against the active workspace root while preserving the rule that
printing a path grants no read and triggers no read. When a clicked bare filename does not
exist at the workspace root, immediately failing with a not-found error forces the user to
search manually and breaks the view-first agent loop.

## Decision

When the user explicitly activates a terminal file link whose target is a bare filename
(contains no `/`, is not `.` or `..`, and is not a `file://` URI) and that entry does not
exist at the active workspace root, the terminal path activation coordinator queries the
existing main-owned filename search owner (`FilenameSearchCoordinator`) for the terminal's
active host-qualified workspace through a narrow port.

- **Exact case-insensitive basename matching.** Only files whose basename equals the clicked
  name case-insensitively are matched. Fuzzy, prefix, substring, and wildcard matching are
  excluded.
- **Existing ignore policy.** The lookup uses the filename search owner's existing ignore
  filter (`includeIgnored: false`, applying `.gitignore` in Git repositories and excluding
  `.git`).
- **Single complete match.** When the search completes without truncation and returns exactly
  one match, hvir opens that file directly. The viewer tab shows the full resolved path, and
  any `:line` or `:line:column` suffix applies.
- **Multiple matches with bounded `stat` ordering.** When multiple files match, the filename
  search owner runs bounded concurrent `ProjectHost.stat` off the render thread and sorts the
  matches by modification time descending (with deterministic path tie-breaks). The workbench
  presents a picker showing each match's workspace-relative path; selecting a row opens that
  file with any `:line` or `:line:column` suffix preserved.
- **Incomplete search safety.** When traversal or result limits truncate the search, hvir
  never auto-opens a single match or falls through to a definitive not-found; it presents
  the picker with a visible note that the search was incomplete (including when zero matches
  were found in the scanned portion).
- **No match and unchanged paths.** When a complete search finds no match, hvir falls
  through to the existing not-found viewer result. Full paths, `file://` URIs, relative paths
  containing directories (such as `src/index.ts` or `./design.md`), symlinks escaping the
  workspace root, and bare filenames that exist at the workspace root retain their existing
  [ADR-045](ADR-045-explicit-outside-project-viewing.md) behavior without triggering a search.
- **No read on print, local/SSH parity, and lifetime safety.** Printing a bare filename
  triggers no search and grants no read. Local and SSH workspaces share the same
  host-qualified `ProjectHost` and filename search path. Workspace generations and renderer
  revocation cancel in-flight searches, reject late results, and dismiss stale pickers.

## Consequences

Users follow bare filenames printed by agents in both local and SSH workspaces with one click
(or one picker choice when ambiguous) without adding a second search index, background
scanner, or shell current-directory tracker. Bounded `stat` keeps multi-match ordering
responsive over SFTP without stalling the render thread, while incomplete-search handling
prevents silently opening the wrong file in oversized workspaces.

## Rejected alternatives

- **Tracking the shell's current working directory.** Fragile across subshells, harnesses,
  and remote sessions, and unnecessary when the workspace filename search owner already exists.
- **Fallback search for relative paths with directories (e.g., `src/index.ts`).** Broadens
  ambiguity and scope beyond bare filenames; kept out of scope.
- **Fuzzy or partial matching on click.** Risks opening unrelated files from ambiguous output.
- **Including ignored files unconditionally or adding a new search index.** Duplicates
  filename search policy and violates ADR-014's single-owner rule.
- **Searching outside the terminal's workspace.** Violates workspace confinement for implicit
  lookup while [ADR-045](ADR-045-explicit-outside-project-viewing.md) already covers explicit
  absolute paths.

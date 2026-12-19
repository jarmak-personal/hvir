# Packaging and GitHub Releases

The release installer provides automatic package selection and lifecycle handling:

```sh
curl -fsSL https://github.com/jarmak-personal/hvir/releases/latest/download/install.sh | bash
```

To inspect the exact release-owned installer before running it:

```sh
curl -fsSLO https://github.com/jarmak-personal/hvir/releases/latest/download/install.sh
less install.sh
bash install.sh
```

The release-owned installer selects and verifies the native package for the current supported
platform. Users may also [install the existing packages manually](manual-installation.md) with
macOS Installer or Linux `apt`, after explicit preparation and verification. That path supports
clean native installs, native updates, and package-owned removal; legacy npm migration and purge
remain with the release installer. [ADR-044](adr/ADR-044-manual-native-package-installation.md)
owns this narrow support-policy change. Unaffected distribution, trust, privilege, lifecycle,
and migration rules in [ADR-022](adr/ADR-022-platform-native-github-release-installation.md) and
Linux capability rules in [ADR-028](adr/ADR-028-capability-based-debian-linux-installation.md)
remain authoritative.

Pull-request CI runs verification, Linux Electron smoke, CodeQL analysis, and temporarily
`npm run smoke:macos:ci` against the unpackaged build on Apple silicon,
covering the focused custom-profile PTY lifecycle, source/diff position, platform, and renderer
recovery contracts. Terminal presentation remains in the full local/pre-push `npm run
smoke:macos` command. Capacity runs only through the controlled `gauntlet` /
`performance:capacity` path. Native package construction and installed acceptance belong to the
exact-source Release run described below. These commands are locally reproducible only on a
matching supported platform; CI supplies cross-platform correctness evidence, not an authoritative
quantitative performance verdict.

Installed-package acceptance launches the public command with fresh disposable roots, waits for
the package-owned main process and a live renderer, and then proves the complete test-owned
process group stops. It also inspects the actual packaged application for production worker
entrypoints, the matching native `node-pty` payload, and absence of the Electron smoke graph and
activation path. This exact-artifact boundary does not claim that the installed application
loaded `node-pty` or completed a utility-process round trip; matching-target unpackaged Electron
smoke owns those behavioral contracts.

## Supported targets

| Platform | Architecture | Artifact | Compatibility contract |
| --- | --- | --- | --- |
| Linux | x64 | `.deb` | Debian package tools, glibc 2.35+, GCC 12 libstdc++6+, required libraries, production Chromium sandbox |
| Linux | arm64 | `.deb` | Debian package tools, glibc 2.35+, GCC 12 libstdc++6+, required libraries, production Chromium sandbox |
| modern macOS | Apple silicon (`arm64`) | flat `.pkg` | macOS Installer or `/usr/sbin/installer` |

Linux support is capability-based, not an `ID`, `ID_LIKE`, or `VERSION_ID` allowlist. The
continuing matrix exercises Ubuntu 22.04 LTS, Ubuntu 24.04 LTS, and current Debian stable on both
released architectures. Compatible Debian-package derivatives and future versions do not need an
identity exception. Non-Debian package managers, Intel macOS, Windows, drag-and-drop
installation, DMG, ZIP, AppImage, Homebrew, Snap, Flatpak, and other package formats are not
release targets.

The installed package owns the `hvir` command. Pass a local project directory to open it
directly:

```sh
hvir .
```

`hvir [project]` accepts one local directory. Relative paths resolve from the caller's current
directory; an invalid path fails before Electron starts. Running `hvir` without a project
preserves the remembered-workspace behavior. Startup errors remain attached to the invoking
terminal.

## Installer and trust contract

`releases/latest/download/install.sh` resolves to an installer stored with a specific immutable
GitHub Release. That installer:

1. Detects one supported operating system and architecture and checks its required capabilities
   without elevation.
2. Selects one exact artifact from the same release.
3. Downloads it over GitHub HTTPS.
4. Verifies its SHA-256 digest against the release-specific digest embedded in the installer.
5. Invokes only the exact native package operation that requires elevation.

The installer never executes an unverified native package. Before Linux elevation it requires
the Debian `dpkg` and `apt` tools, verifies glibc 2.35 or newer, checks the available Chromium
sandbox path, and simulates installation of the verified package so missing system libraries or
repository dependencies fail without changing the system. A clean installation requires Bash
and the platform's native package tools; it does not require GitHub CLI, Node.js, npm, `cosign`,
or an hvir-specific verifier.

GitHub HTTPS and the immutable release are the bootstrap trust root. GitHub's generated release
attestation is an additional audit path, not a prerequisite for installation. Maintainers and
auditors can independently verify the published release and assets with `gh release verify` and
`gh release verify-asset`.

## Native package ownership

### Linux

The installer downloads the matching x64 or arm64 `.deb`, verifies it, and asks `apt` to perform
the installation or update. The package installs hvir into a root-owned system location and owns
Chromium's setuid sandbox helper. When the active kernel exposes the Ubuntu 24.04-style
`apparmor_restrict_unprivileged_userns` policy, the installer validates the packaged AppArmor 4
profile before elevation and the package lifecycle loads, updates, unloads, and removes it. Hosts
without that restriction receive no hvir AppArmor profile. Production launch never adds
`--no-sandbox` and does not require a user to edit AppArmor, change a sysctl, or repair ownership
or permissions.

### macOS

The Apple-silicon application is signed with a Developer ID Application identity. A Developer ID
Installer identity signs the flat `.pkg`; Apple notarizes the package, and the released artifact
carries a stapled ticket. The package owns:

- `/Applications/hvir.app`
- `/usr/local/bin/hvir`

After digest verification, the installer asks `/usr/sbin/installer` to install the package
noninteractively. The manual path opens the verified `.pkg` in Installer.app and uses the same
package scripts and system destinations; it does not copy an extracted app into Applications.

The protected signed-package workflow is the reusable macOS builder owned by Release. It accepts
only the exact merged source selected by Release and uses the `native-release-signing`
environment. Configure that environment with required reviewer and deployment-branch protection,
with the default branch permitted for release. Configure these environment secrets:

- `MACOS_APPLICATION_CERTIFICATE` and `MACOS_APPLICATION_CERTIFICATE_PASSWORD`: the
  electron-builder-compatible Developer ID Application certificate and password.
- `MACOS_INSTALLER_CERTIFICATE` and `MACOS_INSTALLER_CERTIFICATE_PASSWORD`: the
  electron-builder-compatible Developer ID Installer certificate and password.
- `MACOS_NOTARY_KEY`, `MACOS_NOTARY_KEY_ID`, and `MACOS_NOTARY_ISSUER_ID`: the App Store Connect
  API private key, key ID, and issuer ID used by `notarytool`.
- `MACOS_TEAM_ID`: the expected Apple Developer team identifier checked during installed-package
  acceptance.
- `IMMUTABLE_RELEASES_READ_TOKEN`: a fine-grained GitHub token restricted to this repository with
  read-only Administration permission, used only to verify immutable releases are enabled before
  publication. The workflow's built-in token remains the release publication credential.

The protected workflow refuses tags and source commits not contained in the release branch. It
signs the hardened application and installer, notarizes and staples the package, validates both
identities and Gatekeeper acceptance, and retains the package only after native install, update,
launch, and removal acceptance passes.

The separately signed [macOS LAN SSH coexistence application](macos-ssh-acceptance.md) is
contributor acceptance tooling, not another installer or release artifact. It reuses the protected
Developer ID Application input but has a distinct bundle identity and state root; it does not
change the release package, notarization, `/Applications/hvir.app`, or `/usr/local/bin/hvir`
contract.

## Install, update, uninstall, and purge

Run the same release installer for a clean install or an update. Native package managers replace
the installed version. An unsuccessful operation reports the failed stage and either retains the
previous working installation or leaves an explicitly recoverable native package-manager state;
it never reports a launchable partial version as success.

The [manual guide](manual-installation.md#remove-hvir) documents native removal with user data
preserved. The installer also owns automatic uninstall and explicit purge modes. Default uninstall
removes package-owned application, command, and system-integration files while preserving:

- application settings;
- registered-project metadata;
- local and remote project directories; and
- all other user-authored data.

Run default uninstall with:

```sh
curl -fsSL https://github.com/jarmak-personal/hvir/releases/latest/download/install.sh |
  bash -s -- --uninstall
```

Purge requires explicit intent:

```sh
curl -fsSL https://github.com/jarmak-personal/hvir/releases/latest/download/install.sh |
  bash -s -- --uninstall --purge
```

After package removal succeeds, purge reports and removes only these current-user roots:

| Platform | Settings | Cache |
| --- | --- | --- |
| Linux | `${XDG_CONFIG_HOME:-~/.config}/hvir` | `${XDG_CACHE_HOME:-~/.cache}/hvir` |
| macOS | `~/Library/Application Support/hvir` | `~/Library/Caches/hvir` |

The paths in the Linux row use an absolute `XDG_CONFIG_HOME` or `XDG_CACHE_HOME` when set and
otherwise use the shown home-directory fallback. Purge never deletes a registered local or
remote project directory.

During migration, native installation completes before legacy state is removed. The installer
removes an existing npm `hvir` launcher only after proving that it belongs to `hvir-workbench`.
It removes hvir's derived npm native cache only after the native installation succeeds. An
ambiguous command is retained and reported rather than overwritten or deleted silently.

Published `hvir-workbench` and platform payload packages remain immutable npm history. npm
publication stops and those packages are deprecated only after the complete native installation
and migration contract passes cumulative acceptance.

## Release contents and workflow

The `Release` workflow (`.github/workflows/release.yml`) is the publication path. Trigger it via
`workflow_dispatch` on `main` with `bump` (`current`, `patch`, `minor`, or `major`) and an optional
`draft` toggle (defaults to `false`, publishing immediately as Latest):

1. `prepare` selects the version. For `patch`, `minor`, or `major`, it updates `package.json` and
   `package-lock.json` and pushes a direct version-bump commit to `main` (requiring Repository admin
   bypass on the `main` ruleset; otherwise bump in a PR and run with `bump=current`). Re-running
   with `bump=current` cleanly retries an unfinished release or repairs an existing draft.
2. `agent-clients` builds the four remote SSH `hvir-agent` binaries (`linux-x64`, `linux-arm64`,
   `macos-x64`, `macos-arm64`).
3. `build-linux` (`ubuntu-22.04` and `ubuntu-22.04-arm`) builds `libghostty` + native bindings,
   assembles the bundled clients, packs the `.deb`, and runs deterministic structural checks
   (`dpkg-deb`, `inspect-packaged-runtime.mts`, `native-terminal/inspect-package.mts`).
4. `build-macos` (`macos-15`, `environment: native-release-signing`) builds `libghostty` + native
   bindings, signs and notarizes the `.pkg`, staples the ticket, and runs deterministic signature
   and runtime checks (`xcrun stapler validate`, `pkgutil --check-signature`, `spctl`, `codesign`,
   `inspect-packaged-runtime.mts`, `native-terminal/inspect-package.mts`).
5. `publish` downloads the three packages, runs `npm run assemble:native-release` to generate
   `install.sh`, `SHA256SUMS`, `release-manifest.json`, `hvir-skillager-<version>.zip`, and
   `THIRD_PARTY_NOTICES.md`, creates the release tag at the exact prepared commit via the release
   ref-write token (avoiding `GITHUB_TOKEN` 403s if `.github/workflows/` changes on `main` during
   the build), uploads everything into a draft GitHub Release first using `--verify-tag` (so
   partial uploads never go live), and publishes it as Latest unless `draft=true`.

Full installed-package smoke scripts (`npm run smoke:linux:installed`, `npm run smoke:macos:installed`)
remain available for local and native-terminal PR qualification without gating releases on Xvfb/CDP
UI timing.

A completed release contains these assets:

- `hvir-<version>-linux-x64.deb`;
- `hvir-<version>-linux-arm64.deb`;
- `hvir-<version>-darwin-arm64.pkg`;
- `hvir-skillager-<version>.zip`;
- `install.sh`;
- `SHA256SUMS`;
- `release-manifest.json`; and
- `THIRD_PARTY_NOTICES.md`.

The release manifest binds the hvir version and source tag, exact source commit, supported
platforms and architectures, artifact names and SHA-256 digests, installer digest, and notices
digest. `SHA256SUMS` covers every release asset except itself.

The historical `hvir-workbench`, `hvir-linux-x64`, `hvir-linux-arm64`, and
`hvir-darwin-arm64` npm packages remain deprecated; release automation never publishes to npm.

Run the [Phase 8 gauntlet](phase8-performance-gauntlet.md) on a controlled matching host before
release. Implementation and acceptance evidence belongs in the governing issues, commits, pull
requests, and releases rather than in ADRs.

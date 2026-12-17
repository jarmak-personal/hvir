import { readFileSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

const builder = parse(
  readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8'),
) as Record<string, Record<string, unknown>>
const packageJson = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as { scripts: Record<string, string> }
const preinstallUrl = new URL('../build/pkg-scripts/preinstall', import.meta.url)
const preinstall = readFileSync(preinstallUrl, 'utf8')
const postinstallUrl = new URL('../build/pkg-scripts/postinstall', import.meta.url)
const postinstall = readFileSync(postinstallUrl, 'utf8')
const nativeCommand = readFileSync(
  new URL('../build/native/hvir-command', import.meta.url),
  'utf8',
)
const installedSmokeUrl = new URL(
  '../scripts/run-macos-package-smoke.sh',
  import.meta.url,
)
const installedSmoke = readFileSync(installedSmokeUrl, 'utf8')
const packagedRuntimeInspection = readFileSync(
  new URL('../scripts/inspect-packaged-runtime.mts', import.meta.url),
  'utf8',
)
const installedStartupProbe = readFileSync(
  new URL('../scripts/installed-startup-probe.mts', import.meta.url),
  'utf8',
)
const ciSource = readFileSync(
  new URL('../.github/workflows/ci.yml', import.meta.url),
  'utf8',
)
const ci = parse(ciSource) as {
  jobs: Record<
    string,
    {
      name: string
      'runs-on': string
      env: Record<string, string>
      secrets?: string
      steps: Array<{ name: string; run?: string }>
    }
  >
}
const releaseSource = readFileSync(
  new URL('../.github/workflows/release.yml', import.meta.url),
  'utf8',
)
const releaseWorkflow = parse(releaseSource) as {
  jobs: Record<
    string,
    {
      environment?: string
      steps?: Array<{
        env?: Record<string, string>
        name: string
        run?: string
        uses?: string
        with?: Record<string, unknown>
      }>
    }
  >
}

describe('macOS native package contract', () => {
  it.each([
    { mode: 'structural', sign: 7, verify: 9, status: 0, calls: [] },
    { mode: 'signed', sign: 0, verify: 0, status: 0, calls: ['sign', 'verify'] },
    { mode: 'signed', sign: 7, verify: 0, status: 7, calls: ['sign'] },
    { mode: 'signed', sign: 0, verify: 9, status: 9, calls: ['sign', 'verify'] },
  ])(
    'keeps previous fixture mode $mode signing=$sign verification=$verify truthful',
    ({ mode, sign, verify, status, calls }) => {
      const marker = '  >"$old_root/hvir.app/Contents/Resources/hvir-previous-only.txt"\n'
      const begin = installedSmoke.indexOf(marker) + marker.length
      const end = installedSmoke.indexOf('\npkgbuild --analyze', begin)
      expect(begin).toBeGreaterThan(marker.length)
      expect(end).toBeGreaterThan(begin)
      const result = spawnSync(
        '/bin/bash',
        [
          '-eu',
          '-c',
          `
        codesign() {
          if [[ "$1" == '--force' ]]; then
            test "$*" = '--force --deep --sign - --options runtime --entitlements build/entitlements.mac.plist /owned/previous/hvir.app'
            printf 'sign\\n'
            return "$SIGN_RESULT"
          fi
          test "$*" = '--verify --deep --strict --verbose=2 /owned/previous/hvir.app'
          printf 'verify\\n'
          return "$VERIFY_RESULT"
        }
        old_root=/owned/previous
        package_mode=$PACKAGE_MODE
        ${installedSmoke.slice(begin, end)}
      `,
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            PACKAGE_MODE: mode,
            SIGN_RESULT: String(sign),
            VERIFY_RESULT: String(verify),
          },
        },
      )
      expect(result.status).toBe(status)
      expect(result.stderr).toBe('')
      expect(result.stdout.trim() ? result.stdout.trim().split('\n') : []).toEqual(calls)
    },
  )
  it.each([
    {
      mode: 'structural',
      verifier: '7',
      status: 0,
      calls: ['move', 'manifest', 'startup', 'move'],
    },
    {
      mode: 'signed',
      verifier: '0',
      status: 0,
      calls: ['move', 'signature', 'manifest', 'startup', 'move'],
    },
    { mode: 'signed', verifier: '7', status: 7, calls: ['move', 'signature'] },
  ])(
    'keeps relocation mode $mode/$verifier truthful and preserves strict signed refusal',
    ({ mode, verifier, status, calls }) => {
      const begin = installedSmoke.indexOf(
        '\nif [[ "${HVIR_NATIVE_PACKAGE_ACCEPTANCE:-}" == \'1\' ]]; then\n  relocated_application=',
      )
      const end = installedSmoke.indexOf('\nif HOME=', begin)
      expect(begin).toBeGreaterThan(0)
      expect(end).toBeGreaterThan(begin)
      const result = spawnSync(
        '/bin/bash',
        [
          '-eu',
          '-c',
          `
      sudo() { test "$1" = mv; printf 'move\\n'; }
      codesign() {
        test "$*" = '--verify --deep --strict /owned/relocated-hvir.app'
        printf 'signature\\n'
        return "$VERIFY_RESULT"
      }
      node() {
        case "$1" in
          scripts/native-terminal/inspect-package.mts)
            test -z "\${HVIR_PROJECT_ROOT:-}"
            printf 'manifest\\n' ;;
          scripts/installed-startup-probe.mts)
            test "$HVIR_PROJECT_ROOT" = "$project_root"
            printf 'startup\\n' ;;
          *) return 91 ;;
        esac
      }
      package_mode=$PACKAGE_MODE
      invocation_root=/owned
      application=/Applications/hvir.app
      project_root=/owned/repository
      unset HVIR_PROJECT_ROOT
      ${installedSmoke.slice(begin, end)}
      test -z "\${HVIR_PROJECT_ROOT:-}"
    `,
        ],
        {
          env: {
            ...process.env,
            HVIR_NATIVE_PACKAGE_ACCEPTANCE: '1',
            PACKAGE_MODE: mode,
            VERIFY_RESULT: verifier,
          },
          encoding: 'utf8',
        },
      )
      expect(result.status).toBe(status)
      expect(result.stderr).toBe('')
      expect(result.stdout.trim().split('\n')).toEqual(calls)
    },
  )
  it('builds one non-relocatable Apple-silicon package with atomic bundle upgrades', () => {
    expect(builder.mac?.target).toEqual(['pkg'])
    expect(builder.mac?.icon).toBe('build/icon-macos.icns')
    expect(builder.mac).not.toHaveProperty('identity')
    expect(builder.mac?.hardenedRuntime).toBe(true)
    expect(builder.mac?.entitlements).toBe('build/entitlements.mac.plist')
    expect(builder.mac?.entitlementsInherit).toBe('build/entitlements.mac.inherit.plist')
    expect(builder.pkg).toMatchObject({
      artifactName: 'hvir-${version}-macos-${arch}.${ext}',
      scripts: 'pkg-scripts',
      installLocation: '/Applications',
      allowAnywhere: false,
      allowCurrentUserHome: false,
      allowRootDirectory: true,
      isRelocatable: false,
      isVersionChecked: true,
      hasStrictIdentifier: true,
      overwriteAction: 'upgrade',
    })
    expect(packageJson.scripts['pack:mac:arm64']).toContain(
      'electron-builder --mac pkg --arm64',
    )
    expect(packageJson.scripts['pack:mac:arm64:signed']).toContain(
      '--config.forceCodeSigning=true',
    )
  })

  it('installs an owned command and exact removal inventory transactionally', () => {
    expect(statSync(preinstallUrl).mode & 0o111).not.toBe(0)
    expect(preinstall).toContain('hvir-native-package-command-v1')
    expect(preinstall).toContain('hvir-native-package-inventory-v1')
    expect(preinstall).toContain('preflight refused unowned command')
    expect(preinstall).toContain('preflight refused unowned inventory')
    expect(statSync(postinstallUrl).mode & 0o111).not.toBe(0)
    expect(postinstall).toContain('application="$volume_root/Applications/hvir.app"')
    expect(postinstall).toContain('command="$command_dir/hvir"')
    expect(postinstall).toContain('inventory="$inventory_dir/package-inventory-v1.txt"')
    expect(postinstall).toContain('hvir-native-package-command-v1')
    expect(postinstall).toContain('hvir-native-package-inventory-v1')
    expect(nativeCommand).toContain(
      "application='/Applications/hvir.app/Contents/MacOS/hvir'",
    )
    expect(nativeCommand).toContain('exec "$application" "$@"')
    expect(postinstall).toContain('/bin/cp -- "$command_source" "$transaction/hvir"')
    expect(postinstall).toContain('refusing to replace an unowned hvir command')
    expect(postinstall).toContain('/bin/mv -- "$transaction/hvir" "$command"')
    expect(postinstall).toContain('hvir package configuration failed while $stage')
    expect(postinstall).not.toMatch(
      /Library\/Preferences|Application Support\/hvir\/settings/,
    )
  })

  it('accepts install, failed update retention, package runtime structure, startup, and removal', () => {
    expect(statSync(installedSmokeUrl).mode & 0o111).not.toBe(0)
    expect(installedSmoke).toContain("GITHUB_ACTIONS:-}\" != 'true'")
    expect(installedSmoke).toContain('pkgutil --check-signature')
    expect(installedSmoke).toContain('xcrun stapler validate')
    expect(installedSmoke).toContain('spctl --assess --type exec')
    expect(installedSmoke).toContain('spctl --assess --type install')
    expect(installedSmoke).toContain('"$old_installer" | tee "$install_log"')
    expect(installedSmoke).toContain('--version 0.0.0')
    expect(installedSmoke).toContain(
      'Postinstall-rejected package update unexpectedly succeeded.',
    )
    expect(installedSmoke).toContain(
      'sudo /usr/bin/install -o root -g wheel -m 0755 "$unowned_command" "$command"',
    )
    expect(installedSmoke).toContain('"$current_installer" | tee "$install_log"')
    expect(installedSmoke).toContain('assert_installer_output "$install_log"')
    expect(installedSmoke).toContain(
      'Successful installer output exposed implementation diagnostics.',
    )
    expect(installedSmoke).toContain('run_installed_startup retained-after-failed-update')
    expect(installedSmoke).toContain('assert_packaged_runtime')
    expect(installedSmoke).toContain('--native-platform darwin')
    expect(installedSmoke).toContain('run_installed_startup current')
    expect(installedSmoke).not.toContain('run_installed_smoke')
    expect(installedSmoke).toContain('"$current_installer" --uninstall --purge')
    expect(installedSmoke).toContain('scripts/render-native-installer.mjs')
    expect(installedSmoke).toContain('HVIR_FAKE_NPM_PREFIX="$legacy_prefix"')
    expect(installedSmoke).toContain('test ! -e "$legacy_launcher"')
    expect(installedSmoke).toContain(
      'PATH="$legacy_prefix/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"',
    )
    expect(installedSmoke).toContain(
      "PATH='/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'",
    )
    expect(installedSmoke).toContain("PATH='/usr/bin:/bin:/usr/sbin:/sbin'")
    expect(installedSmoke).toContain('otool -L "$executable"')
    expect(installedSmoke).toContain('find "$application" -type f -name \'*.node\'')
    expect(installedSmoke).toContain("-path '*/prebuilds/darwin-arm64/*'")
    expect(installedSmoke).toContain('Installed native module is not an arm64 Mach-O:')
    expect(installedSmoke).toContain(
      'codesign --verify --strict --verbose=2 "$packaged_pty"',
    )
    expect(installedSmoke).toContain("grep -Eq 'flags=.*runtime'")
    expect(installedSmoke).toContain('com.apple.security.cs.allow-jit')
    expect(installedSmoke).toContain('pkgutil --files "$receipt" |')
    expect(installedSmoke).toContain('cmp build/icon-macos.icns "$installed_icon"')
    expect(installedSmoke).toContain("grep -Fx 'hvir.app/Contents/MacOS/hvir' >/dev/null")
    expect(installedSmoke).not.toContain('pkgutil --files "$receipt" | grep -Fq')
    expect(installedSmoke).toContain('test -d "$project_root/.git"')
    expect(installedSmoke).not.toMatch(/open -a|Installer\.app|\/usr\/bin\/open/)
    expect(packagedRuntimeInspection).toContain("'/out/main/echo-worker.js'")
    expect(packagedRuntimeInspection).toContain("'/out/main/git-worker.js'")
    expect(packagedRuntimeInspection).toContain("'HVIR_SMOKE'")
    expect(installedStartupProbe).toContain("process.command.includes('--type=renderer')")
    expect(installedStartupProbe).toContain("HVIR_SMOKE: '1'")
  })

  it('keeps credentials out of CI and signs, notarizes, staples, and verifies macOS packages in release', () => {
    expect(ci.jobs['native-macos-package']).toBeUndefined()
    expect(ci.jobs['signed-macos-epic-acceptance']).toBeUndefined()
    expect(ciSource).not.toMatch(/MACOS_(APPLICATION|INSTALLER|NOTARY|TEAM)/)

    const signed = releaseWorkflow.jobs['build-macos']
    if (!signed?.steps) throw new Error('Missing build-macos release job')
    expect(signed.environment).toBe('native-release-signing')
    expect(releaseSource).toContain('MACOS_APPLICATION_CERTIFICATE')
    expect(releaseSource).toContain('MACOS_INSTALLER_CERTIFICATE')
    expect(releaseSource).toContain('MACOS_NOTARY_KEY')
    expect(releaseSource).toContain('Require macOS signing credentials')
    expect(releaseSource).toContain('xcrun stapler staple "$pkg"')
    const verifyIndex = signed.steps.findIndex(
      (step) => step.name === 'Staple and verify signature and runtime payload',
    )
    const uploadIndex = signed.steps.findIndex(
      (step) => step.name === 'Upload macOS package',
    )
    expect(verifyIndex).toBeGreaterThanOrEqual(0)
    expect(uploadIndex).toBeGreaterThan(verifyIndex)
    expect(signed.steps[verifyIndex]?.run).toContain('pkgutil --check-signature')
    expect(signed.steps[verifyIndex]?.run).toContain('codesign --verify --deep --strict')
    expect(signed.steps[uploadIndex]).toMatchObject({
      uses: 'actions/upload-artifact@v7',
      with: {
        name: 'release-macos-arm64',
        path: 'dist/hvir-*-darwin-arm64.pkg\ndist/macos-team-id.txt\n',
        'if-no-files-found': 'error',
        'retention-days': 1,
      },
    })
  })
})
